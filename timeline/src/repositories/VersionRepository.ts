/**
 * Git-like Version Repository for content-addressable storage and delta-based versioning
 *
 * This implements a storage system similar to Git:
 * - Content-addressable objects (stored by SHA-256 hash)
 * - Tree objects that map entity IDs to content hashes, a large one stored as
 *   its difference from an earlier whole one (see `treeStorage.ts`)
 * - Version refs that store deltas from parent versions
 * - Pack files for compressing old versions
 */

import { beginCommit, checkpoint, commitSection, detachedFromRequest } from '@/utils/requestBudget';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { syncDirectory, writeFileAtomically } from '@/utils/atomicWrite';
import { DataCorruptionError, type FailedRead, NotFoundError, UnreadableRecordsError } from '@/utils/errors';
import { withWholeReadSlot } from '@/utils/wholeReads';
import {
  CalendarChange,
  ContentObject,
  TreeObject,
  VersionRef,
  VersionOperation,
  EntityType,
  MergeParent,
  UnreadableRecord,
} from '../models/Graph';
import {
  PackContent,
  PackedTrees,
  PackEnvelope,
  applyDelta,
  decodeTreeFile,
  deltaFor,
  encodePack,
  encodeTreeFile,
  hashOf,
  openPack,
  readPackEnvelope,
  treeOfPack,
  verifyPack,
} from './treeStorage';

export interface VersionRepositoryConfig {
  dataDir: string;
  packThreshold?: number; // Number of versions before packing (default: 100)
}

/**
 * Represents changes to be committed
 */
export interface EntityChanges {
  added: Array<{ type: EntityType; id: string; data: Record<string, unknown> }>;
  modified: Array<{ type: EntityType; id: string; data: Record<string, unknown> }>;
  deleted: Array<{ type: EntityType; id: string }>;
}

/**
 * How a tree is resolved. By default an entry whose object cannot be read is
 * left out. `strict` makes it throw (`UnreadableRecordsError`) instead: for
 * every entry (`true`), or for the entries a predicate names -- those a caller
 * would otherwise mistake for entities the tree does not hold.
 */
export interface ResolveOptions {
  strict?: boolean | ((type: EntityType, id: string) => boolean);
  /** Collects the entries left out because their object could not be read (not strict). */
  unreadable?: UnreadableRecord[];
}

/**
 * Full graph data resolved from a tree
 */
export interface ResolvedGraphData {
  events: Record<string, Record<string, unknown>>;
  arcs: Record<string, Record<string, unknown>>;
  relationships: Record<string, Record<string, unknown>>;
  pressures: Record<string, Record<string, unknown>>;
}

/**
 * Which entries of a tree to resolve: a list of ids, or every entry of the
 * kind (`'all'`). A kind left out is not read at all.
 */
export interface TreeSelection {
  events?: string[] | 'all';
  arcs?: string[] | 'all';
  relationships?: string[] | 'all';
  pressures?: string[] | 'all';
}

/**
 * Lets the job that commits a large change follow it and stop it. Nothing of
 * a commit counts until its version is recorded, so throwing from either call
 * leaves the graph exactly as it was.
 */
export interface CommitControl {
  /** The change of the graph's calendars that the version is part of, recorded with it. */
  calendarChange?: CalendarChange;
  /** Called as each change is written, before the version is recorded. */
  onProgress?(done: number, total: number): void;
  /**
   * Called once, with everything written but the version: the last chance to
   * refuse. When it returns, the version is recorded.
   */
  beforeRecord?(planned: { version: number; treeHash: string }): Promise<void> | void;
}

/**
 * Thrown by `commit` when the caller supplied an `expectedParentVersion` that no
 * longer matches the graph's head. It means another commit landed between the
 * caller reading the graph and committing to it, so the changes were computed
 * against a tree that is no longer the parent. Callers that can recompute (a
 * merge) retry; callers that cannot should surface it.
 */
export class StaleVersionError extends Error {
  constructor(
    public readonly graphId: string,
    public readonly expectedParentVersion: number | null,
    public readonly actualParentVersion: number | null
  ) {
    super(
      `Graph ${graphId} advanced from version ${expectedParentVersion ?? 'none'} to ` +
        `${actualParentVersion ?? 'none'} while the commit was in flight`
    );
    this.name = 'StaleVersionError';
  }
}

/**
 * Simple async mutex for preventing concurrent commits to the same graph
 */
class GraphMutex {
  private locks: Map<string, Promise<void>> = new Map();

  async acquire(graphId: string): Promise<() => void> {
    // Wait for any existing lock to release
    while (this.locks.has(graphId)) {
      await this.locks.get(graphId);
    }

    // Create a new lock
    let release: () => void;
    const lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.locks.set(graphId, lock);

    return () => {
      this.locks.delete(graphId);
      release!();
    };
  }
}

const KINDS = ['events', 'arcs', 'relationships', 'pressures'] as const;
const KIND_TYPES = { events: 'event', arcs: 'arc', relationships: 'relationship', pressures: 'pressure' } as const;

const MAX_KEPT_TREES = 8;

/** How many object files a commit writes, and flushes to disk, at once. */
const OBJECT_WRITES_AT_ONCE = 32;

/** Of so many records that cannot be read, it is looked at why (`unreadable`). */
const REASONS_LOOKED_AT = 20;

/** How many object files are read at once when a whole graph, or a part of one, is read. */
const OBJECT_READS_AT_ONCE = 32;

/**
 * One small file. `fs.promises.readFile` opens a `FileHandle` for each, which
 * costs several times what reading an object does; a graph has thousands.
 */
const readObjectFile = promisify(fs.readFile) as (file: string, encoding: 'utf-8') => Promise<string>;

/** A graph's head, whole, with each object by its hash (see `readHead`). */
interface HeadData {
  hash: string;
  data: ResolvedGraphData;
  objects: Map<string, Record<string, unknown>>;
}

/** How many graphs' heads are kept whole: the one being worked on, and the one before it. */
const HEADS_KEPT = 2;

/**
 * A tree whose JSON is shorter than this is stored whole, as plain JSON: it
 * fits the one disk block its difference from another would take as well.
 */
const SMALL_TREE = 4096;

/**
 * How many trees in a row are stored as differences from one whole tree. It
 * bounds what one lost file can take with it; the cost of a whole tree is
 * shared by this many edits. A difference is never taken from another
 * difference, so any tree is read from two files at most.
 */
const MAX_TREES_PER_BASE = 64;

/** A difference is stored only while it is at most this part of the whole tree. */
const MAX_DELTA_SHARE = 1 / 8;

/**
 * How long a tree that could not be rebuilt is taken for lost before the
 * version records are read for it again: packing and merging can ask for the
 * same one many times over. Its own file is looked for each time all the same.
 */
const REBUILD_RETRY_MS = 10_000;

/** At most so many trees are remembered as lost. */
const MAX_LOST_TREES = 1000;

/** The part of a tree that holds entities of each type. */
const KIND_OF = {
  event: 'events',
  arc: 'arcs',
  relationship: 'relationships',
  pressure: 'pressures',
} as const satisfies Record<EntityType, keyof TreeObject>;

/** For how long a removal of files may keep the commits of its graph waiting before it lets them pass. */
const REMOVAL_STEP_MS = 50;

/** Let whatever else waits run before going on. */
const othersFirst = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A tree in memory, with how it is stored. */
interface LoadedTree {
  hash: string;
  tree: TreeObject;
  /** The whole tree a new tree after this one may be stored against, and how many already are; absent when none may. */
  base?: { hash: string; tree: TreeObject; count: number };
}

/**
 * The commit lock and the pack runs of a data directory, shared by every
 * VersionRepository on it. Several services build their own repository on
 * the one directory; with a lock each, a GC, a rollback or a merge through
 * one could run between the object writes and the version record of a commit
 * through another (and two commits could take one version number).
 */
interface SharedVersionState {
  commitMutex: GraphMutex;
  packing: Map<string, Promise<void>>;
  /** The collection in flight, by graph: whoever asks for one meanwhile gets its outcome (see `gc`). */
  collecting: Map<string, Promise<{ removedObjects: number; freedBytes: number }>>;
  /** Graphs no commit may write to, with the error a commit is refused with (see `refuseVersionWrites`). */
  refused: Map<string, Error>;
  /** The rebuild of a lost tree in flight, by graph and hash: whoever else needs that tree waits for it (see `rebuildTree`). */
  rebuilding: Map<string, Promise<LoadedTree>>;
  /** Trees that could not be rebuilt, with when and why: not tried again for `REBUILD_RETRY_MS`, unless a record came or went. */
  lostTrees: Map<string, { at: number; stamp: string; reason: string }>;
}

const sharedStates = new Map<string, SharedVersionState>();

/**
 * The one name of a data directory, whatever spelling reached it: the real
 * path of its nearest ancestor that exists, with the rest appended. A
 * directory not made yet thus gets the name it will have once made, even
 * under a symlinked parent (macOS's /tmp, a linked home). `exists` says
 * whether the directory itself was there.
 */
export function dataDirectoryKey(dataDir: string): { key: string; exists: boolean } {
  const resolved = path.resolve(dataDir);
  const missing: string[] = [];
  let ancestor = resolved;
  for (;;) {
    try {
      const real = fs.realpathSync(ancestor);
      return { key: path.join(real, ...missing), exists: missing.length === 0 };
    } catch {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) return { key: resolved, exists: false };
      missing.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

function sharedStateFor(key: string): SharedVersionState {
  let state = sharedStates.get(key);
  if (!state) {
    state = {
      commitMutex: new GraphMutex(),
      packing: new Map(),
      collecting: new Map(),
      refused: new Map(),
      rebuilding: new Map(),
      lostTrees: new Map(),
    };
    sharedStates.set(key, state);
  }
  return state;
}

/**
 * Refuse every commit to a graph of a data directory, through any repository
 * on it, for the rest of this process, with `error`: a graph whose live store
 * could not be repaired at startup (#56). Its version history is refused as
 * well as its live store, so a rollback, merge or import, which commits first
 * and then rebuilds the live store, is refused before it records anything.
 */
export function refuseVersionWrites(dataDir: string, graphId: string, error: Error): void {
  sharedStateFor(dataDirectoryKey(dataDir).key).refused.set(graphId, error);
}

/** Lift the refusal of `refuseVersionWrites` for one graph: it was repaired, or its repair starts over. */
export function allowVersionWrites(dataDir: string, graphId: string): void {
  sharedStateFor(dataDirectoryKey(dataDir).key).refused.delete(graphId);
}

/** Lift every refusal of `refuseVersionWrites` on a data directory: a repair starting over decides afresh. */
export function clearVersionWriteRefusals(dataDir: string): void {
  sharedStateFor(dataDirectoryKey(dataDir).key).refused.clear();
}

/** Only a directory that is not there means "nothing in it"; any other failure to list it is an error. */
async function listDirectory(dir: string): Promise<string[]> {
  try {
    return await fs.promises.readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** A tree with the changes of some versions made to it, in order, as the commits made them; `start` is left as it is. */
function replay(start: TreeObject, versions: VersionRef[]): TreeObject {
  const tree: TreeObject = {
    events: { ...start.events },
    arcs: { ...start.arcs },
    relationships: { ...start.relationships },
    pressures: { ...start.pressures },
  };
  for (const { changes } of versions) {
    for (const { type, id, hash } of [...changes.added, ...changes.modified]) tree[KIND_OF[type]][id] = hash;
    for (const { type, id } of changes.deleted) delete tree[KIND_OF[type]][id];
  }
  return tree;
}

/** The hash of every record a tree names. */
function* namesIn(tree: TreeObject): Generator<string> {
  for (const kind of KINDS) for (const id in tree[kind]) yield tree[kind][id];
}

/** The state of a file, or null when it has none that can be read. */
async function statOrNull(file: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.stat(file);
  } catch {
    return null;
  }
}

/** Whether an error of a file read says only that there is no such file. */
function isNotThere(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

/**
 * Whether an error says that reading a file failed though it is there, for all
 * anyone knows (EMFILE, EACCES, EIO). The reason may pass, unlike a missing
 * file or one that was read and is damaged (torn JSON, a zlib `Z_` error).
 */
function isFailedRead(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && code !== 'ENOENT' && !code.startsWith('Z_');
}

/** Whether an error says that the machine was short of something for the moment, and nothing of the file. */
function isBusy(error: unknown): boolean {
  return ['EMFILE', 'ENFILE', 'EAGAIN', 'EBUSY', 'ENOMEM'].includes(
    (error as NodeJS.ErrnoException | undefined)?.code ?? ''
  );
}

/**
 * How many other states of a lost record are looked at for the one it was put
 * together from, and how many versions are gone through for them, once the
 * newest that can be read is known (`findOlderRecords`).
 */
const OLDER_STATES_COMPARED = 50;
const OLDER_VERSIONS_COMPARED = 2000;

/** The hash a record's object is stored under: it tells whether data put together again is what a lost object held. */
export function hashOfRecord(type: EntityType, data: Record<string, unknown>): string {
  return hashOf(JSON.stringify({ type, data } satisfies ContentObject));
}

/** A record whose object is lost, and what the history still has of it (`findOlderRecords`). */
export interface LostRecord {
  /** The hash of the lost object (`hashOfRecord`). */
  hash: string;
  /** The newest other state of the record that can be read, or an older one that `matches`, with the version that wrote it. */
  older?: { version: number; data: Record<string, unknown> };
}

/**
 * What tells that a file is still the one that was read. The change time is in
 * it because a good copy put back over a damaged file can have its size and
 * its modification time.
 */
function stampOf(stat: fs.Stats): string {
  return `${stat.size}@${stat.mtimeMs}/${stat.ctimeMs}`;
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A temporary file this old is left by a write that died: no write in flight takes minutes. */
const STALE_TEMPORARY_MS = 10 * 60 * 1000;

/**
 * A pack file names the versions it holds: `pack_v<start>-<end>_<stamp>.json`.
 * Packs written before the name carried the range are read once for it.
 */
const PACK_NAME = /^pack_v(\d+)-(\d+)_[^/]*\.json$/;

/**
 * Whether something read from the file of version `number` is that version's
 * record (and not `{}`, a number, torn JSON's remains, or the record of another
 * version copied there: a commit after it would number itself over a good one).
 */
function isVersionRef(value: unknown, number: number): value is VersionRef {
  if (!value || typeof value !== 'object') return false;
  const ref = value as Partial<VersionRef>;
  return (
    ref.version === number &&
    typeof ref.treeHash === 'string' &&
    !!ref.changes &&
    Array.isArray(ref.changes.added) &&
    Array.isArray(ref.changes.modified) &&
    Array.isArray(ref.changes.deleted)
  );
}

/**
 * Thrown when a version file is there but cannot be read, where taking it for
 * "not there" would do harm: the newest version (the next commit would number
 * itself over it, or 0 over the first), or one a pack or a collection must
 * account for (what it names would be deleted).
 *
 * `damaged`: the file was read but is not a version (torn by a crash before
 * writes were atomic, or corrupted). Otherwise reading it failed (`readCode`:
 * EACCES, EMFILE, EIO...), and the file may be fine.
 */
export class UnreadableVersionError extends DataCorruptionError {
  /** The code it is answered with, as for any other damage; the file system's own is `readCode`. */
  readonly code = 'DATA_CORRUPTION';
  readonly damaged: boolean;
  readonly readCode: string | undefined;

  constructor(
    public readonly graphId: string,
    public readonly version: number,
    { cause, latest = false }: { cause?: unknown; latest?: boolean } = {}
  ) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    const damaged = cause === undefined || code === undefined;
    const file = `graphs/${graphId}/versions/${version}.json`;
    const effect = latest
      ? 'The graph records no new version until it can be read: a write fails, and is undone or (a deletion, for one) stays in the live store only.'
      : 'Versions are still recorded, but packing leaves it loose and garbage collection of the graph refuses to run until it can be read.';
    const advice =
      code === 'ENOENT'
        ? `${file} was listed and then vanished: most likely an operation running at the same time (a pack) moved it. Retry; nothing needs moving.`
        : damaged
          ? latest
            ? `It is damaged: stop the app and put ${file} back from a backup of the data directory if there is one. If not, move it out of the data directory: the next write then records version ${version} again, on top of what came before it. ` +
              `What the damaged version ${version} changed, and the writes made while versions were not recorded, then stay in the live store only and never reach the history.`
            : `It is damaged: put ${file} back from a backup of the data directory if there is one. If not, leave it where it is: only version ${version} cannot be opened, and a collection only frees disk space. ` +
              'Moving it out lets collections run again, and they then remove for good the records that only that version has.'
          : `Reading ${file} failed with ${code}: the file may be intact, so do not move it; fix the cause (permissions, open files, the disk) and retry.`;
    super(
      `Version ${version} of graph ${graphId} is stored but cannot be read. ${effect} ${advice} (See "Durability in local mode" in timeline/README.md.)`,
      file,
      undefined,
      undefined,
      undefined,
      cause instanceof Error ? cause : undefined
    );
    this.damaged = damaged;
    this.readCode = code;
  }
}

export class VersionRepository {
  private readonly dataDir: string;
  private readonly packThreshold: number;
  /** The state this repository shares with the others on its data directory, once that directory exists (see `shared`). */
  private sharedState: SharedVersionState | undefined;
  /** The tree last read or stored for each graph (see `getTree`), least recently used first, at most `MAX_KEPT_TREES`. */
  private readonly headTrees = new Map<string, LoadedTree>();
  /** The whole head of the graphs last read with `readHead`. */
  private readonly headData = new Map<string, HeadData>();

  /**
   * Which trees and objects each pack file of a graph holds, by file, with the
   * file's stamp when it was read. A hash in no pack (an object lost
   * for good, which the metadata summary retries on every commit) then costs
   * a directory listing and a stat per pack, not a read and parse of every
   * pack (#46). A pack whose stamp changed is read again.
   */
  private readonly packIndexes = new Map<string, Map<string, { stamp: string; hashes: Set<string> }>>();

  /** The whole tree last read back from the disk before building on it, for each graph, with its file's stamp (see `readsBack`). */
  private readonly basesReadBack = new Map<string, { hash: string; stamp: string }>();

  /** How many reads failed for another reason than a missing or damaged file (see `noteFailedRead`). */
  private failedReads = 0;
  /** How many of these because the machine was short of something (`isBusy`). */
  private busyReads = 0;
  /** The pack of each graph that last could not be read, though it is there. */
  private readonly failedPacks = new Map<string, FailedRead>();

  /**
   * The pack files found damaged, by graph and file, with the file's stamp:
   * such a pack is not read again until the file changes. `whole`: not even
   * its versions could be read, rather than only its trees and objects.
   */
  private readonly damagedPacks = new Map<string, Map<string, { stamp: string; whole: boolean }>>();

  /** Packs already reported as unreadable (see `reportPack`), logged once each. */
  private readonly reportedPacks = new Set<string>();

  /** Loose versions already reported as clashing with a packed one (see `removePackedLooseVersions`), logged once each. */
  private readonly reportedPackClashes = new Set<string>();

  /** The version range of each pack file whose name does not carry it, by graph and file (a pack is never rewritten). */
  private readonly packRanges = new Map<string, Map<string, { start: number; end: number }>>();

  /**
   * The lock and pack runs shared by every repository on this data directory.
   * Looked up when first used, not when the repository is built (several are
   * built before the directory is made), and again until the directory
   * exists, so every spelling of it reaches one lock.
   */
  private get shared(): SharedVersionState {
    if (this.sharedState) return this.sharedState;
    const { key, exists } = dataDirectoryKey(this.dataDir);
    const state = sharedStateFor(key);
    if (exists) this.sharedState = state;
    return state;
  }

  private get commitMutex(): GraphMutex {
    return this.shared.commitMutex;
  }

  /** The pack run in flight for each graph (shared by the data directory); a commit that falls due meanwhile leaves the versions to it or the next. */
  private get packing(): Map<string, Promise<void>> {
    return this.shared.packing;
  }

  private keepTree(graphId: string, loaded: LoadedTree): void {
    this.headTrees.delete(graphId);
    this.headTrees.set(graphId, loaded);
    while (this.headTrees.size > MAX_KEPT_TREES) {
      const oldest = this.headTrees.keys().next().value;
      if (oldest === undefined) break;
      this.headTrees.delete(oldest);
    }
  }

  /** Drop what is kept in memory for a graph (it is being deleted). */
  forgetGraph(graphId: string): void {
    this.headTrees.delete(graphId);
    this.packIndexes.delete(graphId);
    this.packRanges.delete(graphId);
    this.damagedPacks.delete(graphId);
    this.basesReadBack.delete(graphId);
    this.headData.delete(graphId);
  }

  /** Whether a graph's tree is kept in memory. */
  keepsTree(graphId: string): boolean {
    return this.headTrees.has(graphId);
  }

  /** How many graphs' trees are kept in memory. */
  keptTreeCount(): number {
    return this.headTrees.size;
  }

  constructor(config: VersionRepositoryConfig) {
    this.dataDir = config.dataDir;
    this.packThreshold = config.packThreshold ?? 100;
  }

  /** Wait for the pack run in flight for a graph, if any (packing runs in the background). */
  async waitForPacking(graphId: string): Promise<void> {
    await this.packing.get(graphId)?.catch(() => undefined);
  }

  /**
   * Initialize storage directories for a graph
   */
  async initializeGraph(graphId: string): Promise<void> {
    beginCommit();
    const graphDir = this.getGraphDir(graphId);
    const dirs = [
      graphDir,
      path.join(graphDir, 'objects'),
      path.join(graphDir, 'versions'),
      path.join(graphDir, 'packs'),
    ];

    for (const dir of dirs) {
      await fs.promises.mkdir(dir, { recursive: true });
    }
    // The new directories reach the disk with their parents' entries.
    await syncDirectory(path.dirname(graphDir));
    await syncDirectory(graphDir);

    // Create initial empty tree
    const emptyTree: TreeObject = {
      events: {},
      arcs: {},
      relationships: {},
      pressures: {},
    };
    const treeHash = await this.storeTree(graphId, emptyTree);

    // Store current tree pointer
    await this.flushObjects(graphId);
    await this.setCurrentTree(graphId, treeHash);
  }

  /**
   * Commit changes to create a new version.
   *
   * `mergeParent`, when supplied, records the source graph's head version as the
   * second parent of a merge commit. It is never inferred: a linear commit has no
   * second parent and leaves the field unset.
   *
   * `expectedParentVersion`, when supplied (including `null`, meaning "no
   * versions yet"), is a compare-and-swap guard. Under the commit mutex the
   * graph's head must still equal it or the commit is refused with a
   * `StaleVersionError`. That is what makes a recorded first parent identify the
   * tree the caller actually read.
   */
  async commit(
    graphId: string,
    changes: EntityChanges,
    operation: VersionOperation,
    description?: string,
    userId?: string,
    mergeParent?: MergeParent,
    expectedParentVersion?: number | null,
    control?: CommitControl,
    restoredVersion?: number
  ): Promise<VersionRef> {
    const refused = this.shared.refused.get(graphId);
    if (refused) throw refused;
    // Acquire mutex to prevent concurrent commits to the same graph
    const release = await this.commitMutex.acquire(graphId);
    let versionRef: VersionRef;
    try {
      // A request that timed out while it waited for the mutex records nothing.
      checkpoint();
      versionRef = await this.commitInternal(
        graphId,
        changes,
        operation,
        description,
        userId,
        mergeParent,
        expectedParentVersion,
        control,
        restoredVersion
      );
    } finally {
      release();
    }

    // Every `packThreshold` versions, the versions that have fallen that far
    // behind the head and are not packed yet are packed: in the background,
    // so neither this commit nor other writes to the graph wait for it (#80).
    // The pack takes the mutex only to remove what it has made redundant. The
    // version is recorded whatever happens to the pack, so a failed pack is
    // logged, not thrown.
    const newVersion = versionRef.version;
    if (newVersion > 0 && newVersion % this.packThreshold === 0) {
      void detachedFromRequest(() => this.packDue(graphId, newVersion - this.packThreshold)).catch((error: unknown) => {
        console.error(`Packing the versions of graph ${graphId} failed; they stay loose`, error);
      });
    }
    return versionRef;
  }

  /**
   * Internal commit implementation (must be called with mutex held)
   */
  private async commitInternal(
    graphId: string,
    changes: EntityChanges,
    operation: VersionOperation,
    description?: string,
    userId?: string,
    mergeParent?: MergeParent,
    expectedParentVersion?: number | null,
    control?: CommitControl,
    restoredVersion?: number
  ): Promise<VersionRef> {
    // Get current state. The latest version's tree is the parent: `current.json`
    // is written after the version ref, so it can lag the ref (a crash between
    // the two) but never lead it, and a head that cannot be read is an error,
    // never an empty tree (#57) -- building on an empty tree would drop every
    // entity of the graph from the new head.
    const latestVersion = await this.getLatestVersion(graphId);
    const currentTreeHash = latestVersion ? latestVersion.treeHash : await this.getCurrentTree(graphId);
    const parentTree = currentTreeHash ? await this.loadTree(graphId, currentTreeHash) : undefined;
    const currentTree = parentTree?.tree ?? { events: {}, arcs: {}, relationships: {}, pressures: {} };

    // Compare-and-swap. When the caller names the parent it computed against,
    // refuse to commit if the graph has advanced in the meantime; otherwise the
    // commit would record a first parent that is not the tree it diffed.
    const actualParentVersion = latestVersion?.version ?? null;
    if (expectedParentVersion !== undefined && actualParentVersion !== expectedParentVersion) {
      throw new StaleVersionError(graphId, expectedParentVersion, actualParentVersion);
    }

    const newVersion = (latestVersion?.version ?? -1) + 1;

    // Process changes and build new tree
    // A copy of each map: `currentTree` may be the cached one (`getTree`),
    // which is shared and never written to.
    const newTree: TreeObject = {
      events: { ...currentTree.events },
      arcs: { ...currentTree.arcs },
      relationships: { ...currentTree.relationships },
      pressures: { ...currentTree.pressures },
    };
    const versionChanges: VersionRef['changes'] = {
      added: [],
      modified: [],
      deleted: [],
    };

    const total = changes.added.length + changes.modified.length + changes.deleted.length;
    let written = 0;

    // Their objects first, several files at a time: each is flushed to disk,
    // which takes far longer than writing it.
    const toStore = [...changes.added, ...changes.modified];
    if (toStore.length > 0) control?.onProgress?.(0, total);
    const hashes = await this.storeObjects(graphId, toStore, () => control?.onProgress?.(++written, total));

    // Handle added entities
    for (const [index, entity] of changes.added.entries()) {
      const hash = hashes[index]!;
      this.setEntityHash(newTree, entity.type, entity.id, hash);
      versionChanges.added.push({
        type: entity.type,
        id: entity.id,
        hash,
      });
    }

    // Handle modified entities
    for (const [index, entity] of changes.modified.entries()) {
      const prevHash = this.getEntityHash(currentTree, entity.type, entity.id);
      const hash = hashes[changes.added.length + index]!;
      this.setEntityHash(newTree, entity.type, entity.id, hash);
      versionChanges.modified.push({
        type: entity.type,
        id: entity.id,
        hash,
        prevHash,
      });
    }

    // Handle deleted entities
    for (const entity of changes.deleted) {
      const prevHash = this.getEntityHash(currentTree, entity.type, entity.id);
      this.deleteEntityHash(newTree, entity.type, entity.id);
      versionChanges.deleted.push({
        type: entity.type,
        id: entity.id,
        hash: '',
        prevHash,
      });
    }

    // Store new tree
    const newTreeHash = await this.storeTree(graphId, newTree, parentTree);

    // Create version ref
    const versionRef: VersionRef = {
      graphId,
      version: newVersion,
      timestamp: new Date().toISOString(),
      parentVersion: latestVersion?.version ?? null,
      operation,
      description,
      userId,
      changes: versionChanges,
      treeHash: newTreeHash,
    };

    if (mergeParent) {
      versionRef.mergeParent = mergeParent;
    }
    if (restoredVersion !== undefined) {
      versionRef.restoredVersion = restoredVersion;
    }

    if (control?.calendarChange) versionRef.calendarChange = control.calendarChange;

    // The last point at which a timed-out request can still be refused (the
    // objects and tree written above are content-addressed and unreferenced
    // until the ref lands). From here the version is recorded as a unit: a
    // timeout that arrives meanwhile waits for it (see `commitSection`).
    // The objects and tree reach the disk before the ref that names them.
    await this.flushObjects(graphId);
    checkpoint();
    await commitSection(async () => {
      await control?.beforeRecord?.({ version: newVersion, treeHash: newTreeHash });
      // Store version ref
      await this.storeVersionRef(graphId, versionRef);

      // Update current tree pointer
      await this.setCurrentTree(graphId, newTreeHash);
    });

    return versionRef;
  }

  /**
   * Checkout a specific version
   */
  async checkout(graphId: string, version: number, options: ResolveOptions = {}): Promise<ResolvedGraphData> {
    const versionRef = await this.findVersionRef(graphId, version);

    const tree = await this.getTree(graphId, versionRef.treeHash);
    return this.resolveTree(graphId, tree, options);
  }

  /**
   * The entities of a version's tree that `selection` names, resolved as
   * `checkout` resolves them (same `strict` and `missing` rules), without
   * reading any other object: the cost follows the selection, not the graph.
   */
  async checkoutSelected(
    graphId: string,
    version: number,
    selection: TreeSelection,
    options: ResolveOptions = {}
  ): Promise<ResolvedGraphData> {
    const versionRef = await this.findVersionRef(graphId, version);
    const tree = await this.getTree(graphId, versionRef.treeHash);
    return this.resolveTree(graphId, tree, options, selection);
  }

  /** The head's tree and its hash, or null for a graph with no versions (no objects are read). */
  async getHeadTree(graphId: string): Promise<{ hash: string; tree: TreeObject } | null> {
    const hash = await this.getCurrentTree(graphId, { orCurrent: true });
    return hash ? { hash, tree: await this.getTree(graphId, hash) } : null;
  }

  /**
   * The head's tree and everything it names, for the reads that judge the whole
   * graph over and over. An object is named by the hash of its content, so the
   * ones read last time are still right: after a write only what it changed is
   * read. Kept for the few graphs last read. Read-only: the data is shared.
   * One whose records cannot all be read throws `UnreadableRecordsError`.
   */
  async readHead(graphId: string): Promise<{ hash: string; data: ResolvedGraphData } | null> {
    const head = await this.getHeadTree(graphId);
    if (!head) return null;
    const last = this.headData.get(graphId);
    if (last?.hash === head.hash) {
      this.keepHeadData(graphId, last);
      return last;
    }
    const known = last?.objects;
    const objects = new Map<string, Record<string, unknown>>();
    const data: ResolvedGraphData = { events: {}, arcs: {}, relationships: {}, pressures: {} };
    const wanted = (['events', 'arcs', 'relationships', 'pressures'] as const).flatMap((kind) =>
      Object.entries(head.tree[kind] ?? {}).map(([id, hash]) => ({ kind, id, hash: hash as string }))
    );
    const unread: UnreadableRecord[] = [];
    const read = await this.getObjects(
      graphId,
      wanted.map(({ hash }) => hash).filter((hash) => !known?.has(hash))
    );
    for (const { kind, id, hash } of wanted) {
      const entity = known?.get(hash) ?? read.get(hash)?.data;
      if (!entity) {
        unread.push({ type: KIND_TYPES[kind], id });
        continue;
      }
      objects.set(hash, entity);
      data[kind][id] = entity;
    }
    // Judged without them, the graph would seem not to hold them.
    if (unread.length > 0) throw await this.unreadable(graphId, unread, head.tree);
    const result = { hash: head.hash, data, objects };
    this.keepHeadData(graphId, result);
    return result;
  }

  private keepHeadData(graphId: string, read: HeadData): void {
    this.headData.delete(graphId);
    this.headData.set(graphId, read);
    for (const id of this.headData.keys()) {
      if (this.headData.size <= HEADS_KEPT) break;
      this.headData.delete(id);
    }
  }

  /**
   * How many entities of each kind the graph's head names (no objects are read).
   */
  async getHeadCounts(
    graphId: string
  ): Promise<{ events: number; arcs: number; relationships: number; pressures: number }> {
    const treeHash = await this.getCurrentTree(graphId, { orCurrent: true });
    const tree = treeHash ? await this.getTree(graphId, treeHash) : undefined;
    return {
      events: Object.keys(tree?.events ?? {}).length,
      arcs: Object.keys(tree?.arcs ?? {}).length,
      relationships: Object.keys(tree?.relationships ?? {}).length,
      pressures: Object.keys(tree?.pressures ?? {}).length,
    };
  }

  /**
   * Get the latest version for a graph
   */
  async getLatestVersion(graphId: string): Promise<VersionRef | null> {
    const versionsDir = path.join(this.getGraphDir(graphId), 'versions');

    // Only a versions directory that is not there means "no versions": a
    // listing that fails otherwise (EMFILE, EIO) is an error, or the next
    // commit would number itself 0 and write over the graph's first version.
    const versionNumbers = (await listDirectory(versionsDir))
      .filter((f) => /^\d+\.json$/.test(f))
      .map((f) => parseInt(f, 10))
      .sort((a, b) => b - a);

    if (versionNumbers.length === 0) {
      return null;
    }

    return this.requireVersionRef(graphId, versionNumbers[0], { latest: true });
  }

  /**
   * Get version history for a graph: the versions' records, newest first. Read
   * one pack at a time, so a long history costs the memory of its records and
   * one pack, not of all its packs.
   */
  async getVersionHistory(graphId: string, limit = 50, offset = 0): Promise<{ versions: VersionRef[]; total: number }> {
    // Every version: those with their own file, listed and read first (a
    // pack that runs meanwhile then removes only files already read), and
    // those a pack holds (the range is in the pack's name). A directory that
    // cannot be listed throws. A loose file that is not a version record is
    // left out, and not counted.
    const versionsDir = path.join(this.getGraphDir(graphId), 'versions');
    const looseNumbers = await this.looseVersionNumbers(graphId);
    const loose = new Map<number, VersionRef>();
    const vanished: number[] = [];
    await Promise.all(
      looseNumbers.map(async (number) => {
        try {
          const ref: unknown = JSON.parse(
            await fs.promises.readFile(path.join(versionsDir, `${number}.json`), 'utf-8')
          );
          if (isVersionRef(ref, number)) loose.set(number, ref);
        } catch (error) {
          // Packed and removed since it was listed: the pack has it.
          if (isNotThere(error)) vanished.push(number);
          else this.noteFailedRead(error);
        }
      })
    );
    const packs = await this.listPacks(graphId);
    const numbers = new Set([...loose.keys(), ...vanished]);
    for (const pack of packs) {
      for (let v = pack.start; v <= pack.end; v++) numbers.add(v);
    }
    const versionNumbers = [...numbers].sort((a, b) => b - a);
    const total = versionNumbers.length;
    const paginated = versionNumbers.slice(offset, offset + limit);

    const labels = await this.getVersionLabels(graphId);
    // Each pack a page needs is read once, and only its records (its trees and objects stay compressed).
    const wanted = new Set(paginated.filter((version) => !loose.has(version)));
    const packed = new Map<number, VersionRef>();
    for (const pack of packs) {
      if (![...wanted].some((version) => pack.start <= version && version <= pack.end)) continue;
      for (const ref of (await this.readPack(graphId, pack.file))?.versions ?? []) {
        if (ref.version >= pack.start && ref.version <= pack.end && wanted.delete(ref.version)) {
          packed.set(ref.version, ref);
        }
      }
    }
    const versions: VersionRef[] = [];
    for (const vNum of paginated) {
      const vRef = loose.get(vNum) ?? packed.get(vNum);
      if (vRef) {
        const label = labels[String(vNum)];
        versions.push(label ? { ...vRef, label } : vRef);
      }
    }

    return { versions, total };
  }

  /**
   * Get a specific version ref
   */
  async getVersionRef(graphId: string, version: number): Promise<VersionRef | null> {
    const read = await this.readVersionRef(graphId, version);
    return 'ref' in read ? read.ref : null;
  }

  /**
   * A version, from its own file or a pack; `failure` (why its own file
   * could not be read) when neither has it. A file that is not there is no
   * failure.
   */
  private async readVersionRef(graphId: string, version: number): Promise<{ ref: VersionRef } | { failure?: unknown }> {
    const versionPath = path.join(this.getGraphDir(graphId), 'versions', `${version}.json`);
    let failure: unknown;
    try {
      const ref: unknown = JSON.parse(await fs.promises.readFile(versionPath, 'utf-8'));
      if (isVersionRef(ref, version)) return { ref };
      failure = new Error('not the record of this version');
    } catch (error) {
      // Not there is no failure for a reader; for one that listed it, it vanished.
      failure = error;
    }
    // A version that is packed may still have its own file (a pack whose
    // sources were not all removed yet): the pack's copy serves.
    const packed = await this.getVersionFromPacks(graphId, version);
    return packed ? { ref: packed } : { failure };
  }

  /** A version that is to be opened: a pack that should hold it and cannot be read is named, not taken for "no such version". */
  private async findVersionRef(graphId: string, version: number): Promise<VersionRef> {
    const ref = await this.getVersionRef(graphId, version);
    if (ref) return ref;
    const pack = (await this.listPacks(graphId)).find(({ start, end }) => start <= version && version <= end);
    if (!pack) throw new NotFoundError(`Version ${version} not found for graph ${graphId}`, 'Version', String(version));
    throw new DataCorruptionError(
      `Version ${version} of graph ${graphId} is in graphs/${graphId}/packs/${pack.file}, which is damaged or cannot be read. ` +
        'Only the versions in that file are affected.',
      `graphs/${graphId}/packs/${pack.file}`
    );
  }

  /** A version that must be read: one that cannot throws `UnreadableVersionError`. */
  private async requireVersionRef(
    graphId: string,
    version: number,
    { latest = false }: { latest?: boolean } = {}
  ): Promise<VersionRef> {
    const read = await this.readVersionRef(graphId, version);
    if ('ref' in read) return read.ref;
    throw new UnreadableVersionError(graphId, version, { cause: read.failure, latest });
  }

  /**
   * Rollback to a specific version
   */
  async rollback(
    graphId: string,
    targetVersion: number,
    userId?: string,
    control?: CommitControl
  ): Promise<VersionRef> {
    const targetVersionRef = await this.findVersionRef(graphId, targetVersion);

    // Read whole and strictly, before anything is written: what cannot be read
    // would otherwise be left out of the graph the restore makes.
    const targetTree = await this.getTree(graphId, targetVersionRef.treeHash);
    const targetData = await this.resolveTree(graphId, targetTree, { strict: true });
    const currentHash = await this.getCurrentTree(graphId);
    const changes = this.calculateDiff(
      currentHash ? await this.getTree(graphId, currentHash) : null,
      targetTree,
      targetData
    );

    return this.commit(
      graphId,
      changes,
      'rollback',
      // Read in Version history; the app speaks of restoring, not rolling back.
      `Restored version ${targetVersion}`,
      userId,
      undefined,
      undefined,
      control,
      targetVersion
    );
  }

  /**
   * The data of some entities as the graph's head version holds them, by id.
   * Ids the head does not hold are absent from the result. Used to describe a
   * write in words ("Added link: “A” → “B”") without resolving the whole tree.
   */
  async getHeadEntities(
    graphId: string,
    type: EntityType,
    ids: string[],
    /**
     * `strict`: an entity the tree names whose object cannot be read throws,
     * rather than being left out. `lost` takes the ids of those whose file is
     * gone or holds something else, which then do not throw; one that could not
     * be read for another reason (too many open files) still does.
     */
    { strict = false, lost }: { strict?: boolean; lost?: string[] } = {}
  ): Promise<Record<string, Record<string, unknown>>> {
    const result: Record<string, Record<string, unknown>> = {};
    const treeHash = await this.getCurrentTree(graphId, { orCurrent: true });
    if (!treeHash || ids.length === 0) return result;
    const tree = await this.getTree(graphId, treeHash);
    const key = `${type === 'relationship' ? 'relationships' : `${type}s`}` as keyof TreeObject;
    const entries = tree[key] ?? {};
    for (const id of ids) {
      const hash = entries[id];
      if (!hash) continue;
      const obj = await this.getObject(graphId, hash);
      if (obj) result[id] = obj.data;
      else if (lost && (await this.isLost(graphId, hash))) lost.push(id);
      else if (strict) throw await this.unreadable(graphId, [{ type, id }], tree);
    }
    return result;
  }

  /**
   * What the history has of records of the head whose object is lost: for
   * each, the newest other state of it that can be read. Every write of a
   * record is in the changes of its version, so the versions' own records are
   * gone through, newest first, one file at a time, and only until each has
   * been found; no tree and no other object is read. An id the head does not
   * name is absent. Throws when the machine was too busy to read something: an
   * older state than there is must not be taken for the newest.
   *
   * The newest is not always what the lost one came from: after a rollback it
   * is of the state rolled back. `matches` tells whether a state accounts for
   * the lost hash; while none has, older ones are looked at too (up to a
   * bound), and one that does is taken instead. A deletion ends the search for
   * its record: what was there before it is another record under the same id.
   */
  async findOlderRecords(
    graphId: string,
    type: EntityType,
    ids: string[],
    matches: (data: Record<string, unknown>, lostHash: string) => boolean = () => true
  ): Promise<Map<string, LostRecord>> {
    const found = new Map<string, LostRecord>();
    const treeHash = await this.getCurrentTree(graphId, { orCurrent: true });
    if (!treeHash || ids.length === 0) return found;
    const named = (await this.getTree(graphId, treeHash))[KIND_OF[type]];
    /** The hashes of each still looked for that need no (further) look: they cannot be read, or do not match. */
    const seen = new Map<string, Set<string>>();
    const versionsLeft = new Map<string, number>();
    for (const id of ids) {
      if (!Object.prototype.hasOwnProperty.call(named, id)) continue;
      found.set(id, { hash: named[id]! });
      seen.set(id, new Set([named[id]!]));
      // The bound counts every version gone through, including versions that
      // never touch the record: a record whose only state is the lost head
      // must not make the scan walk the whole history.
      versionsLeft.set(id, OLDER_VERSIONS_COMPARED);
    }
    const busyReads = this.busyReads;
    for await (const { version, changes } of this.versionsNewestFirst(graphId)) {
      for (const { type: kind, id, hash } of [...changes.modified, ...changes.added]) {
        const known = kind === type ? seen.get(id) : undefined;
        if (!known || known.has(hash)) continue;
        known.add(hash);
        const object = await this.getObject(graphId, hash);
        if (!object) continue;
        const record = found.get(id)!;
        const matching = matches(object.data, record.hash);
        if (matching || !record.older) record.older = { version, data: object.data };
        if (matching || known.size > OLDER_STATES_COMPARED) seen.delete(id);
      }
      for (const { type: kind, id } of changes.deleted) if (kind === type) seen.delete(id);
      for (const [id, left] of versionsLeft) {
        if (!seen.has(id)) {
          versionsLeft.delete(id);
          continue;
        }
        if (left <= 1) {
          seen.delete(id);
          versionsLeft.delete(id);
        } else {
          versionsLeft.set(id, left - 1);
        }
      }
      if (seen.size === 0) break;
    }
    if (this.busyReads !== busyReads)
      throw new UnreadableRecordsError(
        graphId,
        [...found.keys()].map((id) => ({ type, id })),
        { passing: true }
      );
    return found;
  }

  /** The records of the versions that can be read, newest first, with only the packs of the one at hand in memory. */
  private async *versionsNewestFirst(graphId: string): AsyncGenerator<VersionRef> {
    // The loose ones are listed first: one packed meanwhile is then in a pack listed after it.
    const loose = new Set(await this.looseVersionNumbers(graphId));
    const packs = (await this.listPacks(graphId)).sort((a, b) => b.end - a.end);
    const open = new Map<string, Map<number, VersionRef>>();
    for (let version = Math.max(-1, ...loose, ...packs.map(({ end }) => end)); version >= 0; version--) {
      checkpoint();
      if (loose.has(version)) {
        const read = await this.readVersionRef(graphId, version);
        if ('ref' in read) {
          yield read.ref;
          continue;
        }
        if (isBusy(read.failure)) this.busyReads++;
      }
      for (const { file, start, end } of packs) {
        if (version < start) open.delete(file);
        if (version < start || version > end) continue;
        if (!open.has(file)) {
          const versions = (await this.readPack(graphId, file))?.versions ?? [];
          open.set(file, new Map(versions.map((ref) => [ref.version, ref])));
        }
        const ref = open.get(file)!.get(version);
        if (!ref) continue;
        yield ref;
        break;
      }
    }
  }

  /** The ids of one kind of entity the graph's head names (no objects are read). */
  async getHeadIds(graphId: string, type: EntityType): Promise<string[]> {
    const treeHash = await this.getCurrentTree(graphId, { orCurrent: true });
    if (!treeHash) return [];
    const tree = await this.getTree(graphId, treeHash);
    const key = `${type === 'relationship' ? 'relationships' : `${type}s`}` as keyof TreeObject;
    return Object.keys(tree[key] ?? {});
  }

  /**
   * Store a content-addressable object
   */
  async storeObject(graphId: string, obj: ContentObject): Promise<string> {
    const content = JSON.stringify(obj);
    const hash = hashOf(content);
    await this.storeContent(this.getObjectPath(graphId, hash), content);
    return hash;
  }

  /**
   * Store an object for each entity, several at a time, and return their
   * hashes in order. `onEach` runs once each is stored; an error it throws (a
   * cancelled job), and a request's time running out, stop the rest. What is
   * stored by then is named by nothing.
   */
  private async storeObjects(
    graphId: string,
    entities: ReadonlyArray<Pick<ContentObject, 'type' | 'data'>>,
    onEach: () => void
  ): Promise<string[]> {
    const hashes = new Array<string>(entities.length);
    let next = 0;
    let stopped = false;
    const store = async (): Promise<void> => {
      while (!stopped && next < entities.length) {
        const index = next++;
        const { type, data } = entities[index]!;
        try {
          checkpoint();
          hashes[index] = await this.storeObject(graphId, { type, data });
          if (!stopped) onEach();
        } catch (error) {
          stopped = true;
          throw error;
        }
      }
    };
    // Every write has ended before this returns or throws, so none lands after the graph's turn.
    const ended = await Promise.allSettled(
      Array.from({ length: Math.min(OBJECT_WRITES_AT_ONCE, entities.length) }, store)
    );
    for (const end of ended) if (end.status === 'rejected') throw end.reason;
    return hashes;
  }

  /**
   * Give `toGraphId` the object files of one of `fromGraphId`'s versions, as
   * further names (hard links) for the same files. An object file is never
   * changed in place, only replaced or removed by name, so the two graphs stay
   * apart; and its bytes are on disk already, so the commit that follows finds
   * each object there instead of writing and flushing it again (thousands of
   * flushes for a large branch). One that cannot be linked (it is in a pack,
   * or the file system has no links) is left to that commit.
   */
  async shareObjects(fromGraphId: string, version: number, toGraphId: string): Promise<void> {
    const ref = await this.getVersionRef(fromGraphId, version);
    if (!ref) return;
    const tree = await this.getTree(fromGraphId, ref.treeHash, { keep: false });
    const hashes = [tree.events, tree.arcs, tree.relationships, tree.pressures].flatMap((kind) => Object.values(kind));
    for (const hash of new Set(hashes)) {
      checkpoint();
      await fs.promises
        .link(this.getObjectPath(fromGraphId, hash), this.getObjectPath(toGraphId, hash))
        .catch(() => undefined);
    }
  }

  /**
   * Write a content-addressed file unless it already holds exactly `content`.
   *
   * The file is written atomically, so a partial one cannot be made from now
   * on; one already torn (by a crash before writes were atomic) is not taken
   * for the object it names: its content is compared, not only its existence
   * (#57), and a file that differs is written again.
   */
  private async storeContent(objectPath: string, content: string): Promise<void> {
    if (await this.holds(objectPath, content)) return;
    // The directory is flushed once, before the version that names the object (`flushObjects`).
    await writeFileAtomically(objectPath, content, { syncDirectory: false });
  }

  /** Whether a file is there and holds exactly `content`. */
  private async holds(filePath: string, content: string): Promise<boolean> {
    try {
      return (await fs.promises.readFile(filePath, 'utf-8')) === content;
    } catch {
      return false;
    }
  }

  /**
   * Get an object by hash
   */
  async getObject(graphId: string, hash: string): Promise<ContentObject | null> {
    try {
      return await this.readOwnObject(graphId, hash);
    } catch (error) {
      if (isBusy(error)) this.busyReads++;
      return (await this.getObjectsFromPacks(graphId, [hash])).get(hash) ?? null;
    }
  }

  /** An object from its own file; throws when that is not there, or does not hold what it is named after. */
  private async readOwnObject(graphId: string, hash: string): Promise<ContentObject> {
    const content = await readObjectFile(this.getObjectPath(graphId, hash), 'utf-8');
    if (hashOf(content) !== hash) throw new Error('it holds something else');
    return JSON.parse(content) as ContentObject;
  }

  /** Whether an object the head names is gone or damaged wherever it was, rather than unreadable just now. */
  private async isLost(graphId: string, hash: string): Promise<boolean> {
    return (await this.whyUnread(graphId, hash)) === 'lost';
  }

  /** Why an object could not be read: it is lost, or a file it is or may be in was not read; undefined when it can be now. */
  private async whyUnread(graphId: string, hash: string): Promise<'lost' | FailedRead | undefined> {
    const failedReads = this.failedReads;
    const own = await this.readOwnObject(graphId, hash).catch((error: unknown) => error as Error);
    if (!(own instanceof Error)) return undefined;
    if (isFailedRead(own)) return this.failedRead(own, this.getObjectPath(graphId, hash));
    if ((await this.getObjectsFromPacks(graphId, [hash])).has(hash)) return undefined;
    return this.failedReads === failedReads ? 'lost' : this.failedPacks.get(graphId);
  }

  private failedRead(error: unknown, file: string): FailedRead {
    const { code = 'unknown', path: at = file } = error as NodeJS.ErrnoException;
    return { code, file: path.relative(this.dataDir, at) };
  }

  /** The error for records of `tree` that cannot be read: damaged ones, or a reading to try again. */
  private async unreadable(
    graphId: string,
    records: UnreadableRecord[],
    tree: TreeObject
  ): Promise<UnreadableRecordsError> {
    let passing = false;
    let failure: FailedRead | undefined;
    for (const { type, id } of records.slice(0, REASONS_LOOKED_AT)) {
      const why = await this.whyUnread(graphId, tree[KIND_OF[type]][id]!);
      if (why === 'lost') continue;
      passing = true;
      // One that stays until somebody sees to it is named: to try again is no advice for it.
      if (why && !isBusy(why)) failure ??= why;
    }
    return new UnreadableRecordsError(graphId, records, { passing, failure });
  }

  /**
   * Many objects by hash, several files at a time; what cannot be read is
   * absent. Those that only packs hold are taken from them together, each
   * pack read once: a pack is parsed whole, however little of it is wanted.
   *
   * A read of many takes one of the few places there are for them
   * (`withWholeReadSlot`), and stops when its request has run out of time.
   */
  async getObjects(graphId: string, hashes: Iterable<string>): Promise<Map<string, ContentObject>> {
    const wanted = [...new Set(hashes)];
    return withWholeReadSlot(wanted.length, () => this.readObjects(graphId, wanted));
  }

  private async readObjects(graphId: string, wanted: string[]): Promise<Map<string, ContentObject>> {
    const found = new Map<string, ContentObject>();
    const absent: string[] = [];
    let next = 0;
    const read = async (): Promise<void> => {
      while (next < wanted.length) {
        checkpoint();
        const hash = wanted[next++];
        try {
          found.set(hash, await this.readOwnObject(graphId, hash));
        } catch {
          absent.push(hash);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(OBJECT_READS_AT_ONCE, wanted.length) }, read));
    if (absent.length > 0) {
      for (const [hash, object] of await this.getObjectsFromPacks(graphId, absent)) found.set(hash, object);
    }
    return found;
  }

  /**
   * Store a tree object: named by the hash of its whole text however it is
   * stored. `after` is the tree it was made from, as loaded: a large tree is
   * stored as its difference from the whole tree that one is stored against
   * (or is), until `MAX_TREES_PER_BASE` are.
   */
  async storeTree(graphId: string, tree: TreeObject, after?: LoadedTree): Promise<string> {
    const content = JSON.stringify(tree);
    const hash = hashOf(content);
    const loaded = await this.writeTree(graphId, hash, tree, content, after);
    this.keepTree(graphId, loaded);
    return hash;
  }

  private async writeTree(
    graphId: string,
    hash: string,
    tree: TreeObject,
    content: string,
    after: LoadedTree | undefined
  ): Promise<LoadedTree> {
    const whole: LoadedTree = { hash, tree, base: { hash, tree, count: 0 } };
    // A `.json` that holds something else (damaged, or another file copied
    // over it) is replaced; a large tree is not written to a new one.
    const jsonPath = this.getObjectPath(graphId, hash);
    if (content.length < SMALL_TREE || (await statOrNull(jsonPath))) {
      await this.storeContent(jsonPath, content);
      return whole;
    }
    // Stored already (a rollback to it, an edit undone): kept as it is,
    // provided it can be read back. One that cannot is written again, whole.
    const treePath = this.getTreePath(graphId, hash);
    const stored = await this.readTreeFile(graphId, hash).then(
      (loaded) => loaded ?? 'absent',
      () => 'damaged' as const
    );
    if (typeof stored !== 'string') return stored;

    const base = after?.base;
    if (stored === 'absent' && base && base.count < MAX_TREES_PER_BASE && (await this.readsBack(graphId, base.hash))) {
      const delta = deltaFor(base.tree, tree, content);
      if (delta && JSON.stringify(delta).length <= content.length * MAX_DELTA_SHARE) {
        const count = base.count + 1;
        await writeFileAtomically(treePath, await encodeTreeFile({ base: base.hash, count, delta }), {
          syncDirectory: false,
        });
        return { hash, tree, base: { ...base, count } };
      }
    }
    await writeFileAtomically(treePath, await encodeTreeFile({ tree }), { syncDirectory: false });
    return whole;
  }

  /**
   * Whether the file of a whole tree gives that tree back, so that another can
   * be stored against it: the tree in memory says nothing about its file. Read
   * once, and again when the file's size or time changes.
   */
  private async readsBack(graphId: string, hash: string): Promise<boolean> {
    const stats = await Promise.all(
      [this.getObjectPath(graphId, hash), this.getTreePath(graphId, hash)].map(statOrNull)
    );
    const stamp = stats.map((stat) => (stat ? stampOf(stat) : '-')).join(' ');
    const known = this.basesReadBack.get(graphId);
    if (known?.hash === hash && known.stamp === stamp) return true;
    const read = await this.readOwnFile(graphId, hash, []);
    if (read?.base?.hash !== hash) return false;
    this.basesReadBack.set(graphId, { hash, stamp });
    return true;
  }

  /**
   * Get a tree object by hash
   */
  async getTree(
    graphId: string,
    hash: string,
    /** `keep: false` reads an older tree without displacing the one kept (the head, usually). */
    options: { keep?: boolean } = {}
  ): Promise<TreeObject> {
    return (await this.loadTree(graphId, hash, options)).tree;
  }

  /**
   * A tree, from its own file or a pack, with how it is stored. `near` is a
   * tree in hand that may share its base, which is then not read again;
   * `reading` names the trees whose files led here. A tree no file gives any
   * more is made again from the version records, unless `rebuild` is false.
   */
  private async loadTree(
    graphId: string,
    hash: string,
    {
      keep = true,
      near,
      reading = [],
      rebuild = true,
    }: { keep?: boolean; near?: LoadedTree; reading?: string[]; rebuild?: boolean } = {}
  ): Promise<LoadedTree> {
    // The tree last read or stored for the graph is kept: a tree is named by
    // the hash of its content, so it cannot be stale, and a write that reads
    // the head several times parses it once. The result is shared: read-only.
    const kept = this.headTrees.get(graphId);
    if (kept?.hash === hash) {
      if (keep) this.keepTree(graphId, kept);
      return kept;
    }

    const failures: string[] = [];
    const loaded = await this.readOwnFile(graphId, hash, failures, { near: near ?? kept, reading, rebuild });
    if (loaded) {
      if (keep) this.keepTree(graphId, loaded);
      return loaded;
    }

    // Check pack files
    const tree = await this.getTreeFromPacks(graphId, hash, failures);
    if (tree) return { hash, tree };

    if (rebuild) {
      try {
        const rebuilt = await this.rebuildTree(graphId, hash, failures);
        if (keep) this.keepTree(graphId, rebuilt);
        return rebuilt;
      } catch (error) {
        failures.push(`it could not be made again from the version records: ${reasonOf(error)}`);
      }
    }
    throw new DataCorruptionError(
      `Tree not found: ${hash} of graph ${graphId}. The versions that have it cannot be opened; others are not affected.` +
        (failures.length > 0 ? ` ${failures.join('; ')}` : '')
    );
  }

  /** A tree from its own `.json` or `.tree` file, whichever holds it; null when neither does, `failures` saying why. */
  private async readOwnFile(
    graphId: string,
    hash: string,
    failures: string[],
    { near, reading, rebuild }: { near?: LoadedTree; reading?: string[]; rebuild?: boolean } = {}
  ): Promise<LoadedTree | null> {
    try {
      // Every release has named a tree by the text it wrote to this file.
      const content = await fs.promises.readFile(this.getObjectPath(graphId, hash), 'utf-8');
      if (hashOf(content) !== hash) throw new Error('it holds something else');
      const tree = JSON.parse(content) as TreeObject;
      return { hash, tree, base: { hash, tree, count: 0 } };
    } catch (error) {
      this.noteFailedRead(error);
      if (!isNotThere(error)) failures.push(`graphs/${graphId}/objects/${hash}.json is damaged: ${reasonOf(error)}`);
    }
    try {
      return await this.readTreeFile(graphId, hash, near, reading, rebuild);
    } catch (error) {
      failures.push(reasonOf(error));
      return null;
    }
  }

  /**
   * Make a tree again whose files are lost or damaged. A version's record says
   * what it added, changed and deleted, so its tree is that of the version
   * before with those changes: from the first version on, or, past a record
   * that is missing, from the nearest earlier tree that can still be read. It
   * counts only if it has the hash it is named by, and is then written back
   * whole, so this happens once for each lost tree.
   *
   * It takes no lock: a commit that needs its head's tree holds the graph's
   * lock already, and the file it writes can hold nothing but that tree. Any
   * number of readers share one run.
   */
  private rebuildTree(graphId: string, hash: string, why: string[]): Promise<LoadedTree> {
    const { rebuilding, lostTrees } = this.shared;
    const key = `${graphId}/${hash}`;
    const running = rebuilding.get(key);
    if (running) return running;
    const run = (async (): Promise<LoadedTree> => {
      const lost = lostTrees.get(key);
      const folders = ['versions', 'packs'].map((name) => statOrNull(path.join(this.getGraphDir(graphId), name)));
      const stamp = (await Promise.all(folders)).map((stat) => stat?.mtimeMs).join(' ');
      if (lost && lost.stamp === stamp && Date.now() - lost.at < REBUILD_RETRY_MS) throw new Error(lost.reason);
      const failedBefore = this.failedReads;
      try {
        const tree = await this.treeFromRecords(graphId, hash);
        lostTrees.delete(key);
        console.warn(
          `Tree ${hash} of graph ${graphId} could not be read and was made again from the version records. ` +
            `Nothing is lost. ${why.join('; ')}`
        );
        try {
          await this.writeRebuilt(graphId, hash, tree);
        } catch (error) {
          // Not stored, so nothing may be stored against it; it is made again when next needed.
          console.error(`Tree ${hash} of graph ${graphId} could not be written back: ${reasonOf(error)}`);
          return { hash, tree };
        }
        return { hash, tree, base: { hash, tree, count: 0 } };
      } catch (error) {
        // Not lost for sure while a file could not be read for a moment (too many
        // open files, a slow disk): the next read tries again.
        this.noteFailedRead(error);
        if (this.failedReads === failedBefore) {
          if (lostTrees.size >= MAX_LOST_TREES) lostTrees.clear();
          lostTrees.set(key, { at: Date.now(), stamp, reason: reasonOf(error) });
        }
        throw error;
      }
    })().finally(() => rebuilding.delete(key));
    rebuilding.set(key, run);
    return run;
  }

  /** Count a file read that failed for a reason that may pass: what follows from it does not hold for long. */
  private noteFailedRead(error: unknown): void {
    if (isFailedRead(error)) this.failedReads++;
  }

  /** Write a rebuilt tree back whole, in the file it is read from first. */
  private async writeRebuilt(graphId: string, hash: string, tree: TreeObject): Promise<void> {
    const content = JSON.stringify(tree);
    const jsonPath = this.getObjectPath(graphId, hash);
    if (content.length < SMALL_TREE || (await statOrNull(jsonPath))) {
      await writeFileAtomically(jsonPath, content);
    } else {
      await writeFileAtomically(this.getTreePath(graphId, hash), await encodeTreeFile({ tree }));
    }
  }

  /** The tree of that hash, worked out from the version records (see `rebuildTree`). */
  private async treeFromRecords(graphId: string, hash: string): Promise<TreeObject> {
    const { versions } = await this.getVersionHistory(graphId, Number.MAX_SAFE_INTEGER, 0);
    const refs = versions.reverse();
    const targets = refs.flatMap((ref, index) => (ref.treeHash === hash ? [index] : []));
    if (targets.length === 0) throw new Error('no version record that can be read names it');

    let reason = '';
    for (const target of targets) {
      // The versions that lead to it, back to the first one or to a missing record.
      let first = target;
      while (first > 0 && refs[first - 1].version === refs[first].version - 1) first--;
      const fromStart = refs[first].version === 0;
      if (fromStart) {
        const tree = replay({ events: {}, arcs: {}, relationships: {}, pressures: {} }, refs.slice(first, target + 1));
        if (hashOf(JSON.stringify(tree)) === hash) return tree;
      }
      for (let from = target - 1; from >= first; from--) {
        let start: TreeObject;
        try {
          start = (await this.loadTree(graphId, refs[from].treeHash, { keep: false, rebuild: false })).tree;
        } catch {
          continue;
        }
        const tree = replay(start, refs.slice(from + 1, target + 1));
        if (hashOf(JSON.stringify(tree)) === hash) return tree;
        // An earlier tree would go through the same records.
        reason = `the records up to version ${refs[target].version} do not lead to it`;
        break;
      }
      reason ||= fromStart
        ? `the records up to version ${refs[target].version} do not lead to it`
        : `the record of version ${refs[first].version - 1} is missing, and no tree between it and version ${refs[target].version} can be read`;
    }
    throw new Error(reason);
  }

  /**
   * A tree from its `.tree` file, checked against its name, or null when it
   * has none. Throws, saying which file is at fault, when it or the whole tree
   * it is stored against cannot be read.
   */
  private async readTreeFile(
    graphId: string,
    hash: string,
    near?: LoadedTree,
    reading: string[] = [],
    rebuild = false
  ): Promise<LoadedTree | null> {
    const file = `graphs/${graphId}/objects/${hash}.tree`;
    let data: Buffer;
    try {
      data = await fs.promises.readFile(this.getTreePath(graphId, hash));
    } catch (error) {
      if (isNotThere(error)) return null;
      this.noteFailedRead(error);
      throw new Error(`${file}: ${reasonOf(error)}`);
    }
    const stored = await decodeTreeFile(data).catch((error: unknown) => {
      throw new Error(`${file} is damaged: ${reasonOf(error)}`);
    });
    if ('tree' in stored) {
      if (hashOf(JSON.stringify(stored.tree)) !== hash) throw new Error(`${file} is damaged: it holds another tree`);
      return { hash, tree: stored.tree, base: { hash, tree: stored.tree, count: 0 } };
    }

    let base = near?.base?.hash === stored.base ? near.base : undefined;
    let baseTree = base?.tree;
    if (!baseTree) {
      // Never so as written, but a file copied over another would send the read round for ever.
      const from = [...reading, hash];
      if (from.includes(stored.base)) throw new Error(`${file} is damaged: it is the difference from itself`);
      try {
        const read = await this.loadTree(graphId, stored.base, { keep: false, reading: from, rebuild });
        baseTree = read.tree;
        // Only a whole tree with its own file is stored against again.
        if (read.base?.hash === stored.base) base = read.base;
      } catch (error) {
        throw new Error(`${file} is the difference from another tree that cannot be read: ${reasonOf(error)}`);
      }
    }
    const tree = applyDelta(baseTree, stored.delta);
    if (hashOf(JSON.stringify(tree)) !== hash) {
      const damaged = hashOf(JSON.stringify(baseTree)) === stored.base ? file : `the file of tree ${stored.base}`;
      throw new Error(`${file} does not give the tree it is named after: ${damaged} is damaged`);
    }
    return { hash, tree, ...(base ? { base: { ...base, count: stored.count } } : {}) };
  }

  /**
   * Resolve a tree to full graph data.
   */
  async resolveTree(
    graphId: string,
    tree: TreeObject,
    { strict = false, unreadable }: ResolveOptions = {},
    selection?: TreeSelection
  ): Promise<ResolvedGraphData> {
    const result: ResolvedGraphData = { events: {}, arcs: {}, relationships: {}, pressures: {} };
    const wanted = KINDS.flatMap((kind) => {
      const ids = selection === undefined ? 'all' : (selection[kind] ?? []);
      return (
        ids === 'all'
          ? Object.keys(tree[kind] ?? {})
          : ids.filter((id) => Object.prototype.hasOwnProperty.call(tree[kind], id))
      ).map((id) => ({
        kind,
        id,
      }));
    });
    const objects = await this.getObjects(
      graphId,
      wanted.map(({ kind, id }) => tree[kind][id])
    );
    const refused: UnreadableRecord[] = [];
    let unreported = 0;
    for (const { kind, id } of wanted) {
      const type = KIND_TYPES[kind];
      const obj = objects.get(tree[kind][id]);
      if (obj) result[kind][id] = obj.data;
      else if (strict === true || (typeof strict === 'function' && strict(type, id))) refused.push({ type, id });
      else if (unreadable) unreadable.push({ type, id });
      else unreported++;
    }
    if (refused.length > 0) throw await this.unreadable(graphId, refused, tree);
    if (unreported > 0) {
      console.error(
        `${unreported} records of graph ${graphId} cannot be read and were left out of what was read of it`
      );
    }
    return result;
  }

  /**
   * Pack the versions that have fallen `packThreshold` behind the head and are
   * not packed yet: from the oldest loose version file up to `upTo` (#80). A
   * pack already running for the graph covers them, or the next one will.
   */
  private async packDue(graphId: string, upTo: number): Promise<void> {
    // A collection counts on the packs and version files it has read.
    for (let running; (running = this.shared.collecting.get(graphId)); ) await running.catch(() => undefined);
    if (this.packing.has(graphId)) return;
    const run = (async () => {
      // Versions a pack already holds whose own files a crash left behind
      // are removed, not packed again (which left two packs over one range).
      const packedUpTo = await this.removePackedLooseVersions(graphId);
      const due = (await this.looseVersionNumbers(graphId)).filter((v) => v > packedUpTo && v <= upTo);
      // A version that cannot be read is left loose, and the readable runs on
      // either side of it are packed: one bad file does not stop packing.
      let run: VersionRef[] = [];
      const packRun = async (): Promise<void> => {
        if (run.length > 0) await this.packVersions(graphId, run[0].version, run[run.length - 1].version);
        run = [];
      };
      for (const version of due) {
        const read = await this.readVersionRef(graphId, version);
        if ('ref' in read && (run.length === 0 || run[run.length - 1].version === version - 1)) {
          run.push(read.ref);
          continue;
        }
        await packRun();
        if ('ref' in read) run.push(read.ref);
        else console.error(new UnreadableVersionError(graphId, version, { cause: read.failure }).message);
      }
      await packRun();
    })();
    this.packing.set(graphId, run);
    try {
      await run;
    } finally {
      if (this.packing.get(graphId) === run) this.packing.delete(graphId);
    }
  }

  /**
   * Remove the own files of versions a pack holds (a crash between writing a
   * pack and removing its sources leaves them), under the commit mutex; the
   * highest version any pack holds, or -1.
   */
  private async removePackedLooseVersions(graphId: string): Promise<number> {
    const packs = await this.listPacks(graphId);
    const packedUpTo = packs.reduce((highest, pack) => Math.max(highest, pack.end), -1);
    const packed = (await this.looseVersionNumbers(graphId)).filter((v) =>
      packs.some((pack) => pack.start <= v && v <= pack.end)
    );
    if (packed.length === 0) return packedUpTo;
    // Never the head: the newest version keeps its own file whatever a pack holds.
    const head = Math.max(...(await this.looseVersionNumbers(graphId)));
    for (const version of packed) {
      const release = await this.commitMutex.acquire(graphId);
      try {
        // Only the own file of the very record the pack holds: a store from
        // before #57 could number a new version over a packed one, and that
        // version is not a leftover of the pack.
        const own = await fs.promises
          .readFile(path.join(this.getGraphDir(graphId), 'versions', `${version}.json`), 'utf-8')
          .then(
            (content) => JSON.parse(content) as unknown,
            () => null
          );
        const inPack = await this.getVersionFromPacks(graphId, version);
        const same =
          isVersionRef(own, version) &&
          !!inPack &&
          own.timestamp === inPack.timestamp &&
          own.treeHash === inPack.treeHash;
        if (!same || version === head) {
          const key = `${graphId}/${version}`;
          if (!this.reportedPackClashes.has(key)) {
            this.reportedPackClashes.add(key);
            console.warn(
              `Version ${version} of graph ${graphId} has its own file and a pack holds a version ${version} too, ` +
                `${version === head ? 'and it is the head' : 'but not the same record'}: both are kept (graphs/${graphId}/versions/${version}.json is read first).`
            );
          }
          continue;
        }
        await fs.promises
          .unlink(path.join(this.getGraphDir(graphId), 'versions', `${version}.json`))
          .catch(() => undefined);
      } finally {
        release();
      }
    }
    return packedUpTo;
  }

  /**
   * The version numbers that have their own file, oldest first. A versions
   * directory that cannot be listed (other than not being there) throws: a
   * collection that took it for "no versions" would delete the head.
   */
  private async looseVersionNumbers(graphId: string): Promise<number[]> {
    const files = await listDirectory(path.join(this.getGraphDir(graphId), 'versions'));
    return files
      .filter((f) => /^\d+\.json$/.test(f))
      .map((f) => parseInt(f, 10))
      .sort((a, b) => a - b);
  }

  /**
   * Pack a range of versions into one file: their refs, their trees (each
   * once) and the objects their changes wrote. The pack is written whole and
   * atomically first, and read back from the disk; only then, under the commit
   * mutex, is what it made redundant removed: the versions' own files, the
   * loose copies of trees and objects nothing newer than the pack still names,
   * and any older pack whose range this one's covers (#80).
   */
  async packVersions(graphId: string, startVersion: number, endVersion: number): Promise<void> {
    const built = await this.buildPack(graphId, startVersion, endVersion);
    if (!built) return;
    const { versions, content } = built;
    const id = `pack_v${startVersion}-${endVersion}_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
    const text = await encodePack(
      { id, createdAt: new Date().toISOString(), versionRange: { start: startVersion, end: endVersion }, versions },
      content
    );

    // Write pack file (whole, or not at all: a reader that finds it can rely on
    // it). The graph's directory is not made again: a graph deleted while its
    // pack was built stays deleted.
    const graphDir = this.getGraphDir(graphId);
    const packsDir = path.join(graphDir, 'packs');
    try {
      await fs.promises.mkdir(packsDir);
      await syncDirectory(graphDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return;
      if (code !== 'EEXIST') throw error;
    }
    const packPath = path.join(packsDir, `${id}.json`);
    await writeFileAtomically(packPath, text);

    // Nothing is removed on the word of the write alone.
    try {
      await verifyPack(await fs.promises.readFile(packPath, 'utf-8'), versions, content);
    } catch (error) {
      await fs.promises.unlink(packPath).catch(() => undefined);
      throw new Error(
        `The pack of versions ${startVersion}-${endVersion} did not read back (${reasonOf(error)}) and was discarded`
      );
    }

    // What is still named by the head or by a version newer than the pack is
    // read before the lock (parsing the trees can take a while in a large
    // graph); under it, only what landed meanwhile is added.
    const named = await this.hashesNamedAfter(graphId, endVersion);

    // What the pack holds is removed under the commit mutex, so no commit is
    // between storing an object and naming it in its tree while it happens.
    // First the version files (every version of the range: a pack is not
    // written when one of them cannot be read). Then each loose tree or object
    // the pack holds, unless something newer than the pack still names it: the
    // head, or a version still loose. Those stay loose, so reading the head
    // never goes to a pack.
    const redundant: Array<{ file: string; hash?: string }> = [
      ...versions.map(({ version }) => ({ file: path.join(graphDir, 'versions', `${version}.json`) })),
      ...Object.keys(content.objects).map((hash) => ({ file: this.getObjectPath(graphId, hash), hash })),
      ...Object.keys(content.trees).flatMap((hash) => [
        { file: this.getTreePath(graphId, hash), hash },
        { file: this.getObjectPath(graphId, hash), hash },
      ]),
    ];
    await this.removeInSteps(
      graphId,
      redundant.filter(({ hash }) => hash === undefined || !named.hashes.has(hash)),
      () => this.addNamedSince(graphId, named),
      async ({ file, hash }) => {
        if (hash === undefined || !named.hashes.has(hash)) await fs.promises.unlink(file);
      }
    );

    await this.removeSupersededPacks(graphId);
  }

  /**
   * What a pack of a range of versions is to hold, read from the store without
   * any lock: versions this far behind the head are never written again. Null
   * when any of them cannot be read: packing it would remove its file without
   * its record being in the pack (`packDue` packs only readable runs).
   */
  private async buildPack(
    graphId: string,
    startVersion: number,
    endVersion: number
  ): Promise<{ versions: VersionRef[]; content: PackContent } | null> {
    const versions: VersionRef[] = [];
    const objects: PackContent['objects'] = {};
    const packedTrees = new PackedTrees();
    let near: LoadedTree | undefined;

    // Collect versions and their objects
    for (let v = startVersion; v <= endVersion; v++) {
      const vRef = await this.getVersionRef(graphId, v);
      if (!vRef) {
        console.error(
          `Version ${v} of graph ${graphId} cannot be read; versions ${startVersion}-${endVersion} stay loose`
        );
        return null;
      }
      versions.push(vRef);

      // Collect tree for this version
      if (!packedTrees.trees[vRef.treeHash]) {
        try {
          // Old trees, read for the pack: not kept, so the head stays in memory.
          near = await this.loadTree(graphId, vRef.treeHash, { keep: false, near });
          // The whole tree it is stored against, when an earlier pack's version
          // has it: this pack holds it too, so that its file can go with the
          // last version that needs it.
          const { base } = near;
          if (base && base.hash !== vRef.treeHash && !packedTrees.trees[base.hash]) {
            const whole = JSON.stringify(base.tree);
            if (hashOf(whole) === base.hash) packedTrees.add(base.hash, base.tree, whole);
          }
          const content = JSON.stringify(near.tree);
          // One that is not what its name says stays where it is, for a person to look at.
          if (hashOf(content) === vRef.treeHash) packedTrees.add(vRef.treeHash, near.tree, content);
          else console.error(`Tree ${vRef.treeHash} of graph ${graphId} does not match its name; it is not packed`);
        } catch (error) {
          // Its files, whatever is left of them, stay loose: only what is in the pack is removed.
          console.error(`Version ${v} of graph ${graphId} is packed without its tree: ${reasonOf(error)}`);
        }
      }

      // Collect objects referenced by this version
      for (const change of [...vRef.changes.added, ...vRef.changes.modified]) {
        if (objects[change.hash]) continue;
        const obj = await this.getObject(graphId, change.hash);
        if (obj) objects[change.hash] = obj;
      }
    }

    return versions.length > 0 ? { versions, content: { objects, trees: packedTrees.trees } } : null;
  }

  /**
   * Every tree and object named by the head or by a version after `endVersion`
   * that still has its own file, and the newest version looked at. Read
   * without the lock; `addNamedSince` adds, under it, what landed meanwhile.
   */
  private async hashesNamedAfter(graphId: string, endVersion: number): Promise<{ hashes: Set<string>; upTo: number }> {
    const named = { hashes: new Set<string>(), upTo: endVersion };
    await this.addNamedSince(graphId, named);
    return named;
  }

  /**
   * Add to `named` the head and every loose version after `named.upTo`: the
   * loose copies a pack leaves in place, so reading them never goes to a pack.
   */
  private async addNamedSince(graphId: string, named: { hashes: Set<string>; upTo: number }): Promise<void> {
    const hashes = named.hashes;
    let near: LoadedTree | undefined;
    const addTree = async (treeHash: string): Promise<void> => {
      if (hashes.has(treeHash)) return;
      hashes.add(treeHash);
      try {
        near = await this.loadTree(graphId, treeHash, { keep: false, near });
      } catch {
        // Passed over like a version that cannot be read, below.
        return;
      }
      if (near.base) hashes.add(near.base.hash);
      for (const entries of [near.tree.events, near.tree.arcs, near.tree.relationships, near.tree.pressures]) {
        for (const hash of Object.values(entries)) hashes.add(hash);
      }
    };
    for (const version of await this.looseVersionNumbers(graphId)) {
      if (version <= named.upTo) continue;
      // A version that cannot be read is passed over: what this keeps loose
      // is kept for speed only (whatever the pack holds, readers find there).
      const ref = await this.getVersionRef(graphId, version);
      if (!ref) continue;
      await addTree(ref.treeHash);
      for (const change of [...ref.changes.added, ...ref.changes.modified]) hashes.add(change.hash);
      named.upTo = version;
    }
    const head = await this.getCurrentTree(graphId);
    if (head) await addTree(head);
  }

  /**
   * The pack files of a graph with the version range each holds. The range is
   * read from the file name, or -- for a pack named before names carried it --
   * from the pack itself, once per process.
   */
  private async listPacks(graphId: string): Promise<Array<{ file: string; start: number; end: number }>> {
    const packsDir = path.join(this.getGraphDir(graphId), 'packs');
    const files = (await listDirectory(packsDir)).filter((f) => f.endsWith('.json'));
    const known = this.packRanges.get(graphId) ?? new Map<string, { start: number; end: number }>();
    this.packRanges.set(graphId, known);
    const packs: Array<{ file: string; start: number; end: number }> = [];
    for (const file of files) {
      const named = PACK_NAME.exec(file);
      if (named) {
        packs.push({ file, start: Number(named[1]), end: Number(named[2]) });
        continue;
      }
      let range = known.get(file);
      if (!range) {
        const pack = await this.readPack(graphId, file);
        if (!pack) continue;
        range = { start: pack.versionRange.start, end: pack.versionRange.end };
        known.set(file, range);
      }
      packs.push({ file, ...range });
    }
    return packs;
  }

  /**
   * Remove every pack whose range another pack covers. Packing used to start
   * from version 0 every time, so each pack held everything the one before it
   * held (#80); the widest is kept, once it is seen to hold all that the other
   * does. Called under the commit mutex.
   */
  private async removeSupersededPacks(graphId: string): Promise<void> {
    const packs = await this.listPacks(graphId);
    const packsDir = path.join(this.getGraphDir(graphId), 'packs');
    for (const pack of packs) {
      const coveredBy = packs.find(
        (other) =>
          other !== pack &&
          other.start <= pack.start &&
          other.end >= pack.end &&
          // Of two packs with one range, the one listed first is kept.
          (other.start < pack.start || other.end > pack.end || packs.indexOf(other) < packs.indexOf(pack))
      );
      if (!coveredBy || !(await this.packHoldsAllOf(graphId, coveredBy.file, pack.file))) continue;
      await fs.promises.unlink(path.join(packsDir, pack.file)).catch(() => undefined);
      this.packRanges.get(graphId)?.delete(pack.file);
    }
  }

  /** Whether one pack can be read and holds every version, tree and object of another. */
  private async packHoldsAllOf(graphId: string, wide: string, narrow: string): Promise<boolean> {
    const contentsOf = async (file: string): Promise<Set<string> | null> => {
      const read = await this.readPackContent(graphId, file);
      if (!read) return null;
      const { pack, content } = read;
      const versions = pack.versions.map(({ version, treeHash }) => `${version} ${treeHash}`);
      return new Set([...versions, ...Object.keys(content.trees), ...Object.keys(content.objects)]);
    };
    const held = await contentsOf(wide);
    const needed = held && (await contentsOf(narrow));
    return !!held && !!needed && [...needed].every((name) => held.has(name));
  }

  /**
   * Garbage collect unreferenced objects. One collection of a graph runs at a
   * time: whoever asks while one runs is given that one's outcome. It runs in
   * its own time, and to its end, whatever becomes of the request that began it.
   */
  gc(graphId: string): Promise<{ removedObjects: number; freedBytes: number }> {
    const running = this.shared.collecting.get(graphId);
    if (running) return running;
    const run = detachedFromRequest(() => this.collect(graphId)).finally(() => this.shared.collecting.delete(graphId));
    this.shared.collecting.set(graphId, run);
    return run;
  }

  /**
   * What the versions name is read without the commit mutex, as it takes long
   * in a large graph. The files are removed under it, in short steps: a commit
   * writes its objects and tree before the version that names them, so a
   * removal between the two would delete the new head (#57). Each step first
   * adds what the versions recorded since name: a commit writes no second file
   * for an object that has one, though nothing named that one until then.
   */
  private async collect(graphId: string): Promise<{ removedObjects: number; freedBytes: number }> {
    // Packing moves versions into packs and removes files too; none begins meanwhile (`packDue`).
    await this.waitForPacking(graphId);
    await this.removeStaleTemporaryFiles(graphId);
    const objectsDir = path.join(this.getGraphDir(graphId), 'objects');
    const files = (await listDirectory(objectsDir)).filter((file) => /\.(json|tree)$/.test(file));
    const nameOf = (file: string): string => file.replace(/\.(json|tree)$/, '');
    const loose = new Set(files.map(nameOf));

    // `keepLoose` stays whatever a pack holds: the head's tree and everything
    // it names (so reading the head never goes to a pack), and every loose
    // version's tree and changes. `needed` stays unless a pack holds it: what
    // the tree of any version names. What the changes of the versions name is
    // not enough: a version record or a pack that is gone takes the names of
    // records with it that later versions still have. Whatever fails to read
    // stops the collection: what it names is unknown, and taking it for
    // "nothing" would delete it.
    const keepLoose = new Set<string>();
    const needed = new Set<string>();
    const walked = new Set<string>();
    const need = (hash: string, tree: TreeObject): void => {
      walked.add(hash);
      for (const name of [hash, ...namesIn(tree)]) if (loose.has(name)) needed.add(name);
    };

    const head = await this.getCurrentTree(graphId);
    if (head) {
      keepLoose.add(head);
      for (const hash of namesIn(await this.getTree(graphId, head, { keep: false }))) keepLoose.add(hash);
    }
    /** The versions whose trees are to be read on their own, one at a time. */
    const toWalk: Array<Pick<VersionRef, 'version' | 'treeHash'>> = [];
    /** The newest version all of whose names are in; what lands after it is added in `catchUp`. */
    let upTo = -1;
    for (const number of await this.looseVersionNumbers(graphId)) {
      const { version, treeHash, changes } = await this.requireVersionRef(graphId, number);
      upTo = version;
      toWalk.push({ version, treeHash });
      keepLoose.add(treeHash);
      for (const change of [...changes.added, ...changes.modified]) keepLoose.add(change.hash);
    }

    // The packs, one at a time: what the trees of their versions name, and
    // what they hold. A loose copy of something a pack holds, and gives back
    // as it was, is redundant (readers fall back to the pack).
    const packHeld = new Set<string>();
    for (const packFile of await listDirectory(path.join(this.getGraphDir(graphId), 'packs'))) {
      if (!packFile.endsWith('.json')) continue;
      const read = await this.readPackContent(graphId, packFile);
      if (!read) {
        throw new DataCorruptionError(
          `graphs/${graphId}/packs/${packFile} cannot be read, so what it holds is unknown and nothing is removed`,
          `graphs/${graphId}/packs/${packFile}`
        );
      }
      const { pack, content } = read;
      for (const [hash, object] of Object.entries(content.objects)) {
        if (loose.has(hash) && !keepLoose.has(hash) && hashOf(JSON.stringify(object)) === hash) packHeld.add(hash);
      }
      const treeOf = (hash: string): TreeObject | undefined => {
        try {
          return treeOfPack(content, hash);
        } catch {
          return undefined;
        }
      };
      for (const hash of Object.keys(content.trees)) {
        if (loose.has(hash) && !keepLoose.has(hash) && treeOf(hash)) packHeld.add(hash);
      }
      for (const [at, { version, treeHash, changes }] of pack.versions.entries()) {
        // A large graph's trees take a while: other requests get their turn.
        if (at % 8 === 0) await othersFirst();
        for (const change of [...changes.added, ...changes.modified])
          if (loose.has(change.hash)) needed.add(change.hash);
        if (walked.has(treeHash)) continue;
        const tree = treeOf(treeHash);
        if (tree) need(treeHash, tree);
        else toWalk.push({ version, treeHash });
      }
    }
    let near: LoadedTree | undefined;
    for (const { version, treeHash } of toWalk) {
      if (walked.has(treeHash)) continue;
      await othersFirst();
      try {
        near = await this.loadTree(graphId, treeHash, { keep: false, near });
      } catch (error) {
        throw new DataCorruptionError(
          `Version ${version} of graph ${graphId} cannot be opened, so which records it needs is unknown and nothing is removed. ` +
            'The graph works without a collection, which only frees disk space. To collect again, put the missing or ' +
            `damaged files back from a backup of the data directory. ${reasonOf(error)}`
        );
      }
      need(treeHash, near.tree);
    }

    // A tree stored as a difference needs the whole tree it is stored against
    // (added to the set while it is walked, so what that one needs is too).
    const staying = new Set([...keepLoose, ...[...needed].filter((hash) => !packHeld.has(hash))]);
    const ownTrees = new Set(files.filter((file) => file.endsWith('.tree')).map(nameOf));
    for (const hash of staying) {
      const base = ownTrees.has(hash) ? await this.baseOf(graphId, hash) : null;
      if (base) staying.add(base);
    }

    // What landed meanwhile, whole: its tree, all that tree names, and the whole tree it is stored against.
    let headSeen = head;
    const catchUp = async (): Promise<void> => {
      const trees: string[] = [];
      for (const number of await this.looseVersionNumbers(graphId)) {
        if (number <= upTo) continue;
        const { treeHash, changes } = await this.requireVersionRef(graphId, number);
        for (const change of [...changes.added, ...changes.modified]) staying.add(change.hash);
        trees.push(treeHash);
        upTo = number;
      }
      const current = await this.getCurrentTree(graphId);
      if (current && current !== headSeen) trees.push(current);
      for (const hash of new Set(trees)) {
        near = await this.loadTree(graphId, hash, { keep: false, near });
        for (const name of [hash, ...namesIn(near.tree)]) staying.add(name);
        const base = (await statOrNull(this.getTreePath(graphId, hash))) ? await this.baseOf(graphId, hash) : null;
        if (base) staying.add(base);
      }
      headSeen = current;
    };

    let removedObjects = 0;
    let freedBytes = 0;
    await catchUp();
    await this.removeInSteps(
      graphId,
      files.filter((file) => !staying.has(nameOf(file))),
      catchUp,
      async (file) => {
        if (staying.has(nameOf(file))) return;
        const objectPath = path.join(objectsDir, file);
        const stats = await fs.promises.stat(objectPath);
        await fs.promises.unlink(objectPath);
        removedObjects++;
        // A file with other names (a branch's, a backup's) stays on the disk under them.
        if (stats.nlink === undefined || stats.nlink <= 1) freedBytes += stats.size;
      }
    );
    return { removedObjects, freedBytes };
  }

  /**
   * Remove files under the commit mutex, a few at a time, so that a commit
   * waits for a step and not for all of them. `before` runs at the start of
   * each step. A file that cannot be removed stays; the next collection tries
   * again.
   */
  private async removeInSteps<T>(
    graphId: string,
    files: T[],
    before: () => Promise<void>,
    remove: (file: T) => Promise<void>
  ): Promise<void> {
    for (let next = 0; next < files.length; ) {
      const release = await this.commitMutex.acquire(graphId);
      try {
        await before();
        const until = Date.now() + REMOVAL_STEP_MS;
        do await remove(files[next++]).catch(() => undefined);
        while (next < files.length && Date.now() < until);
      } finally {
        release();
      }
      // The commits that waited take the mutex before the next step asks for it.
      await othersFirst();
    }
  }

  /**
   * The whole tree that the tree in a `.tree` file is stored against, by hash;
   * null for one stored whole. Throws when that file cannot be
   * read: the collection must not guess which whole tree it needs.
   */
  private async baseOf(graphId: string, hash: string): Promise<string | null> {
    const read = async (): Promise<string | null> => {
      const stored = await decodeTreeFile(await fs.promises.readFile(this.getTreePath(graphId, hash)));
      return 'base' in stored ? stored.base : null;
    };
    try {
      return await read().catch(async () => {
        // Damaged: written again, whole, when the tree is in memory or can be made again.
        const { tree } = await this.loadTree(graphId, hash, { keep: false });
        await this.writeRebuilt(graphId, hash, tree);
        return null;
      });
    } catch (error) {
      const file = `graphs/${graphId}/objects/${hash}.tree`;
      throw new DataCorruptionError(
        `${file} cannot be read (${reasonOf(error)}), so what it needs is unknown and nothing is removed. ` +
          'The graph works without a collection, which only frees disk space; try again later.',
        file
      );
    }
  }

  /**
   * Remove temporary files left by writes that died (a crash between writing
   * a temporary file and renaming it). Only old ones: a write in flight is
   * never minutes old.
   */
  private async removeStaleTemporaryFiles(graphId: string): Promise<void> {
    const graphDir = this.getGraphDir(graphId);
    const now = Date.now();
    for (const dir of [graphDir, ...['objects', 'versions', 'packs'].map((name) => path.join(graphDir, name))]) {
      let files: string[];
      try {
        files = await fs.promises.readdir(dir);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.endsWith('.tmp')) continue;
        const filePath = path.join(dir, file);
        const stats = await fs.promises.stat(filePath).catch(() => null);
        if (stats && now - stats.mtimeMs > STALE_TEMPORARY_MS) {
          await fs.promises.unlink(filePath).catch(() => undefined);
        }
      }
    }
  }

  /**
   * Delete all data for a graph
   */
  async deleteGraph(graphId: string): Promise<void> {
    beginCommit();
    const graphDir = this.getGraphDir(graphId);
    this.forgetGraph(graphId);
    // A metadata write in flight adds a temporary file after `rm` has listed
    // the directory, so its final rmdir fails ENOTEMPTY; `maxRetries` lists and
    // removes again (#45).
    await fs.promises.rm(graphDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }

  /**
   * Remove what a stopped attempt left of a graph that never was one: no list
   * names it, so unlike `deleteGraph` this changes nothing anyone can see, and
   * a request that runs out of time after it has still saved nothing.
   */
  async clearUnlisted(graphId: string): Promise<void> {
    this.headTrees.delete(graphId);
    this.packIndexes.delete(graphId);
    await fs.promises.rm(this.getGraphDir(graphId), { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }

  /**
   * The names authors gave versions, by version number. Stored in
   * labels.json beside the version records, which are never rewritten.
   */
  async getVersionLabels(graphId: string): Promise<Record<string, string>> {
    try {
      const content = await fs.promises.readFile(path.join(this.getGraphDir(graphId), 'labels.json'), 'utf-8');
      const parsed = JSON.parse(content) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
    } catch {
      return {};
    }
  }

  /** Name a version, or clear its name with null. */
  async setVersionLabel(graphId: string, version: number, label: string | null): Promise<void> {
    beginCommit();
    const labels = await this.getVersionLabels(graphId);
    if (label) labels[String(version)] = label;
    else delete labels[String(version)];
    await writeFileAtomically(path.join(this.getGraphDir(graphId), 'labels.json'), JSON.stringify(labels));
  }

  // Private helper methods

  private getGraphDir(graphId: string): string {
    return path.join(this.dataDir, 'graphs', graphId);
  }

  /** Flush the objects directory: the renames of the objects and trees written since the last flush. */
  private async flushObjects(graphId: string): Promise<void> {
    await syncDirectory(path.join(this.getGraphDir(graphId), 'objects'));
  }

  private getObjectPath(graphId: string, hash: string): string {
    return path.join(this.getGraphDir(graphId), 'objects', `${hash}.json`);
  }

  /**
   * A tree in the format of `treeStorage.ts`. Its own extension, so that a
   * release from before it, which reads trees from `<hash>.json`, says "Tree
   * not found" rather than take a difference for a tree.
   */
  private getTreePath(graphId: string, hash: string): string {
    return path.join(this.getGraphDir(graphId), 'objects', `${hash}.tree`);
  }

  /**
   * The head's tree hash: the latest version's tree, which `current.json` is
   * written from after it (so `current.json` can lag it, never lead it), or --
   * for a graph with no version yet -- `current.json` (a new graph's empty
   * tree). Null only for a graph with no head at all.
   *
   * `orCurrent`: when the latest version cannot be read, fall back to
   * `current.json` rather than throw. For reads only: a commit or a
   * collection must not guess at the head.
   */
  private async getCurrentTree(
    graphId: string,
    { orCurrent = false }: { orCurrent?: boolean } = {}
  ): Promise<string | null> {
    try {
      const latest = await this.getLatestVersion(graphId);
      if (latest) return latest.treeHash;
    } catch (error) {
      if (!orCurrent) throw error;
    }
    const currentPath = path.join(this.getGraphDir(graphId), 'current.json');
    try {
      const content = await fs.promises.readFile(currentPath, 'utf-8');
      const data = JSON.parse(content) as { treeHash?: unknown };
      if (typeof data.treeHash === 'string' && data.treeHash) return data.treeHash;
    } catch {
      // Missing or unreadable: no head.
    }
    return null;
  }

  private async setCurrentTree(graphId: string, treeHash: string): Promise<void> {
    const currentPath = path.join(this.getGraphDir(graphId), 'current.json');
    await writeFileAtomically(currentPath, JSON.stringify({ treeHash, updatedAt: new Date().toISOString() }));
  }

  private async storeVersionRef(graphId: string, versionRef: VersionRef): Promise<void> {
    const versionPath = path.join(this.getGraphDir(graphId), 'versions', `${versionRef.version}.json`);
    await writeFileAtomically(versionPath, JSON.stringify(versionRef));
  }

  private getEntityHash(tree: TreeObject, type: EntityType, id: string): string | undefined {
    switch (type) {
      case 'event':
        return tree.events[id];
      case 'arc':
        return tree.arcs[id];
      case 'relationship':
        return tree.relationships[id];
      case 'pressure':
        return tree.pressures[id];
    }
  }

  private setEntityHash(tree: TreeObject, type: EntityType, id: string, hash: string): void {
    switch (type) {
      case 'event':
        tree.events[id] = hash;
        break;
      case 'arc':
        tree.arcs[id] = hash;
        break;
      case 'relationship':
        tree.relationships[id] = hash;
        break;
      case 'pressure':
        tree.pressures[id] = hash;
        break;
    }
  }

  private deleteEntityHash(tree: TreeObject, type: EntityType, id: string): void {
    switch (type) {
      case 'event':
        delete tree.events[id];
        break;
      case 'arc':
        delete tree.arcs[id];
        break;
      case 'relationship':
        delete tree.relationships[id];
        break;
      case 'pressure':
        delete tree.pressures[id];
        break;
    }
  }

  /**
   * The versions of a pack file, its trees and objects unopened; null when it
   * is gone (removed as superseded after the directory was listed) or cannot
   * be read, which is logged. Readers pass over such a pack.
   */
  private async readPack(graphId: string, packFile: string): Promise<PackEnvelope | null> {
    return (await this.readPackFile(graphId, packFile, false))?.pack ?? null;
  }

  /** The versions, trees and objects of a pack; null as for `readPack`, and when the trees and objects are damaged. */
  private async readPackContent(
    graphId: string,
    packFile: string
  ): Promise<{ pack: PackEnvelope; content: PackContent } | null> {
    const read = await this.readPackFile(graphId, packFile, true);
    return read?.content ? { pack: read.pack, content: read.content } : null;
  }

  private async readPackFile(
    graphId: string,
    packFile: string,
    withContent: boolean
  ): Promise<{ pack: PackEnvelope; content?: PackContent } | null> {
    const packPath = path.join(this.getGraphDir(graphId), 'packs', packFile);
    const stat = await statOrNull(packPath);
    const known = this.damagedPacks.get(graphId)?.get(packFile);
    if (stat && known?.stamp === stampOf(stat) && (known.whole || withContent)) return null;
    let pack: PackEnvelope | undefined;
    try {
      pack = readPackEnvelope(await fs.promises.readFile(packPath, 'utf-8'));
      return withContent ? { pack, content: await openPack(pack) } : { pack };
    } catch (error) {
      if (isNotThere(error)) return null;
      this.reportPack(graphId, packFile, error);
      if (isFailedRead(error)) {
        this.failedReads++;
        this.failedPacks.set(graphId, this.failedRead(error, packPath));
        if (isBusy(error)) this.busyReads++;
      } else if (stat) {
        const damaged = this.damagedPacks.get(graphId) ?? new Map<string, { stamp: string; whole: boolean }>();
        this.damagedPacks.set(graphId, damaged.set(packFile, { stamp: stampOf(stat), whole: pack === undefined }));
      }
      return null;
    }
  }

  private reportPack(graphId: string, packFile: string, error: unknown): void {
    const file = `graphs/${graphId}/packs/${packFile}`;
    if (this.reportedPacks.has(file)) return;
    this.reportedPacks.add(file);
    console.error(`${file} cannot be read, so the versions and entities only it holds are missing: ${reasonOf(error)}`);
  }

  private async getVersionFromPacks(graphId: string, version: number): Promise<VersionRef | null> {
    const packsDir = path.join(this.getGraphDir(graphId), 'packs');

    let packFiles: string[];
    try {
      packFiles = await fs.promises.readdir(packsDir);
    } catch {
      // Packs dir might not exist
      return null;
    }
    for (const packFile of packFiles) {
      if (!packFile.endsWith('.json')) continue;
      // A pack whose name carries its range is read only when it holds the version.
      const named = PACK_NAME.exec(packFile);
      if (named && (version < Number(named[1]) || version > Number(named[2]))) continue;
      const pack = await this.readPack(graphId, packFile);
      if (!pack) continue;
      if (version >= pack.versionRange.start && version <= pack.versionRange.end) {
        const found = pack.versions.find((v) => v.version === version);
        if (found) return found;
      }
    }
    return null;
  }

  /**
   * Look `hashes` up in the packs, reading each pack that holds some of them
   * once and one at a time; `take` gets a pack's content and one hash it
   * holds, and says whether that settles the hash. Stops when all are settled.
   */
  private async searchPacks(
    graphId: string,
    hashes: Iterable<string>,
    take: (content: PackContent, hash: string, packFile: string) => boolean
  ): Promise<void> {
    const packsDir = path.join(this.getGraphDir(graphId), 'packs');
    let packFiles: string[];
    try {
      packFiles = await fs.promises.readdir(packsDir);
    } catch {
      // Packs dir might not exist
      return;
    }
    const wanted = new Set(hashes);
    const known = this.packIndexes.get(graphId) ?? new Map<string, { stamp: string; hashes: Set<string> }>();
    const index = new Map<string, { stamp: string; hashes: Set<string> }>();
    try {
      for (const packFile of packFiles) {
        if (wanted.size === 0) break;
        if (!packFile.endsWith('.json')) continue;
        const stat = await statOrNull(path.join(packsDir, packFile));
        if (!stat) continue;
        const stamp = stampOf(stat);
        const entry = known.get(packFile);
        if (entry?.stamp === stamp) {
          index.set(packFile, entry);
          if (![...wanted].some((hash) => entry.hashes.has(hash))) continue;
        }
        // A pack not indexed yet (or changed since), or one that holds a hash: read it.
        // One removed since the listing (superseded by a wider pack) is passed over.
        const content = (await this.readPackContent(graphId, packFile))?.content;
        if (!content) continue;
        const held = new Set([...Object.keys(content.objects), ...Object.keys(content.trees)]);
        index.set(packFile, { stamp, hashes: held });
        for (const hash of [...wanted]) {
          if (!held.has(hash)) continue;
          if (take(content, hash, packFile)) wanted.delete(hash);
          // Damaged in this pack: not looked for here again.
          else held.delete(hash);
        }
      }
    } finally {
      // Only the packs there now: a removed pack is forgotten. A pack this
      // lookup did not reach (it stopped once all were found) keeps its entry;
      // its stamp is checked again at the next lookup.
      for (const packFile of packFiles) {
        const entry = known.get(packFile);
        if (!index.has(packFile) && entry) index.set(packFile, entry);
      }
      this.packIndexes.set(graphId, index);
    }
  }

  /** The objects among `hashes` that some pack holds. */
  private async getObjectsFromPacks(graphId: string, hashes: Iterable<string>): Promise<Map<string, ContentObject>> {
    const found = new Map<string, ContentObject>();
    await this.searchPacks(graphId, hashes, ({ objects }, hash) => {
      if (!objects[hash] || hashOf(JSON.stringify(objects[hash])) !== hash) return false;
      found.set(hash, objects[hash]);
      return true;
    });
    return found;
  }

  /** A tree from a pack; what is wrong with one that has it is added to `failures`. */
  private async getTreeFromPacks(graphId: string, hash: string, failures: string[]): Promise<TreeObject | null> {
    let tree: TreeObject | undefined;
    await this.searchPacks(graphId, [hash], (content, name, packFile) => {
      try {
        tree = treeOfPack(content, name);
      } catch (error) {
        failures.push(`graphs/${graphId}/packs/${packFile} is damaged: ${reasonOf(error)}`);
      }
      return tree !== undefined;
    });
    return tree ?? null;
  }

  /**
   * What turns the tree `current` into `target`, whose records are `data`. By
   * object hash, which is the hash of a record's content: a record of the
   * current tree that cannot be read is still replaced or taken out.
   */
  private calculateDiff(current: TreeObject | null, target: TreeObject, data: ResolvedGraphData): EntityChanges {
    const changes: EntityChanges = { added: [], modified: [], deleted: [] };
    const has = (record: object, id: string): boolean => Object.prototype.hasOwnProperty.call(record, id);
    for (const kind of KINDS) {
      const type = KIND_TYPES[kind];
      const now = current?.[kind] ?? {};
      for (const [id, hash] of Object.entries(target[kind])) {
        if (!has(now, id)) changes.added.push({ type, id, data: data[kind][id] });
        else if (now[id] !== hash) changes.modified.push({ type, id, data: data[kind][id] });
      }
      for (const id of Object.keys(now)) {
        if (!has(target[kind], id)) changes.deleted.push({ type, id });
      }
    }
    return changes;
  }
}
