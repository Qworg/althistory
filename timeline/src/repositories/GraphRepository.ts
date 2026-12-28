/**
 * Graph Repository for managing multiple graphs with versioning
 */

import {
  type WorldCalendarSet,
  inAxisRange,
  isoOfAxisTime,
  sameCalendarSet,
  storedCalendarSet,
  toAxisTime,
} from '@althistory/calendar';
import { beginCommit, checkpoint, commitSection } from '@/utils/requestBudget';
import * as fs from 'fs';
import * as path from 'path';
import { syncDirectory, writeFileAtomically } from '@/utils/atomicWrite';
import { DataCorruptionError } from '@/utils/errors';
import { closeForRemoval, isGraphGone, reopenGraph } from '@/utils/graphReaders';
import { logger } from '@/utils/logger';
import {
  Graph,
  IGraph,
  CreateGraphData,
  UpdateGraphData,
  GraphStatus,
  GraphMetadata,
  VersionRef,
  VersionOperation,
  MergeParent,
  EntityType,
  CalendarChange,
  UnreadableRecord,
  GraphStorage,
  StorageUse,
  TreeObject,
} from '../models/Graph';
import {
  CommitControl,
  VersionRepository,
  EntityChanges,
  ResolvedGraphData,
  ResolveOptions,
  TreeSelection,
  type LostRecord,
} from './VersionRepository';
import { NotFoundError } from '../utils/errors';
import { removeSuggestionFeedback } from './SuggestionFeedbackRepository';

export interface GraphRepositoryConfig {
  dataDir: string;
}

export interface GraphListOptions {
  /** Only the graphs with this status. Without it, deleted graphs and copies still filling are left out. */
  status?: GraphStatus;
  /** List the deleted graphs with the others: for what works on every graph on disk, never for a caller's list. */
  includeDeleted?: boolean;
  /** Keep only the graphs this accepts, before counting and paging. */
  include?: (graphId: string) => boolean;
  limit?: number;
  offset?: number;
}

/** For a branch that is made in steps: it is `copying` (not listed, not opened) until `finishCopy` shows it. */
export interface BranchFill {
  /** Called as each record is copied. Throwing stops the copy; the caller then discards the graph. */
  onProgress(done: number, total: number): void;
}

/** A graph whose removal for good was begun and not finished. */
export interface UnfinishedRemoval {
  id: string;
  /** Its name, when its record can still be read. */
  name?: string;
}

/**
 * What the data directory has of a graph id: a graph that can be opened, a copy
 * still filling, a deleted one, one removed for good (or being so), one whose
 * record cannot be read, or nothing.
 */
export type GraphStanding = 'present' | 'copying' | 'deleted' | 'removed' | 'damaged' | 'absent';

/** Where a graph's folder is moved when it is removed for good, before anything of it is deleted. */
const REMOVING_DIRECTORY = 'graphs-removing';

export interface GraphListResult {
  graphs: IGraph[];
  total: number;
}

/**
 * Repository for Graph CRUD operations with integrated versioning
 */
export class GraphRepository {
  private readonly dataDir: string;
  private readonly versionRepository: VersionRepository;
  private graphsIndexPath: string;

  constructor(config: GraphRepositoryConfig) {
    this.dataDir = config.dataDir;
    this.graphsIndexPath = path.join(this.dataDir, 'graphs', 'index.json');
    this.versionRepository = new VersionRepository({ dataDir: this.dataDir });
  }

  /**
   * Initialize the repository (create directories if needed)
   */
  async initialize(): Promise<void> {
    const graphsDir = path.join(this.dataDir, 'graphs');
    await fs.promises.mkdir(graphsDir, { recursive: true });

    await this.rebuildDamagedIndex();
    if (await this.indexIsReadable()) await this.requireIndex();
  }

  /**
   * The index can take a change: call it before writing anything the index has
   * to agree with. A write refused only at its index step leaves a graph on
   * disk that nothing lists, and the next rebuild would bring it back. Makes
   * the first index if there is none, under the index lock, which reads it
   * again first: another repository may have just created a graph.
   */
  private async requireIndex(): Promise<void> {
    await this.loadIndex();
    try {
      await fs.promises.access(this.graphsIndexPath);
    } catch {
      await fs.promises.mkdir(path.dirname(this.graphsIndexPath), { recursive: true });
      await this.mutateIndex(() => undefined);
    }
  }

  /** Whether the graph index can be read (or there is none yet): false when it is damaged. For the health check. */
  async indexIsReadable(): Promise<boolean> {
    return this.loadIndex().then(
      () => true,
      () => false
    );
  }

  /**
   * An index that is there but is not one (cut short, edited by hand), or is
   * missing while graphs are on disk, is made again from the graphs' own
   * files, which hold all it lists. A damaged file is kept beside it. Which graph was active is lost, so the one last
   * changed is opened. Anything but damage (a folder that cannot be read) is
   * left for the reads to report.
   */
  private async rebuildDamagedIndex(): Promise<void> {
    await this.underIndexLock(async () => {
      try {
        await this.loadIndex();
        return;
      } catch (error) {
        if (!(error instanceof DataCorruptionError)) return;
      }
      const graphsDir = path.dirname(this.graphsIndexPath);
      const entries = await fs.promises.readdir(graphsDir, { withFileTypes: true });
      const found: Array<{ id: string; graph: IGraph | null }> = [];
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        try {
          found.push({ id: entry.name, graph: await this.loadGraphMetadata(entry.name) });
        } catch (error) {
          // A graph whose own file is damaged is still listed, as damaged; a folder without one is no graph.
          if (!isMissingFile(error)) found.push({ id: entry.name, graph: null });
        }
      }
      const time = (at: Date | string | undefined) => new Date(at ?? 0).getTime() || 0;
      found.sort((a, b) => time(a.graph?.createdAt) - time(b.graph?.createdAt));
      const active = found
        .filter(({ graph }) => graph?.status === 'active')
        .sort((a, b) => time(b.graph?.updatedAt) - time(a.graph?.updatedAt))[0];
      const kept = `${this.graphsIndexPath}.damaged-${Date.now()}`;
      const missing = await fs.promises.copyFile(this.graphsIndexPath, kept).then(
        () => false,
        (error: unknown) => {
          if (isMissingFile(error)) return true;
          throw error;
        }
      );
      await this.saveIndex({ graphs: found.map(({ id }) => id), activeGraphId: active?.id ?? null });
      logger.warn(
        `The graph index ${this.graphsIndexPath} was ${missing ? 'missing' : 'damaged'}. It was rebuilt from the graphs on disk: ` +
          `${found.length} found, ${active ? `"${active.graph?.name}" (${active.id}) made the active one` : 'none active'}.` +
          (missing ? '' : ` The damaged file was kept as ${kept}.`)
      );
    });
  }

  /**
   * Create a new graph
   */
  async create(data: CreateGraphData): Promise<Graph> {
    // The first durable step is the point of no return (see requestBudget.ts).
    beginCommit();
    const graph = new Graph(data);
    // An id given again (only a test or a tool gives one) names a graph that is there.
    reopenGraph(graph.id);
    // Refused before anything is written: a graph the index cannot take in would be left as a folder nothing lists.
    await this.requireIndex();

    // Initialize version storage for this graph
    await this.versionRepository.initializeGraph(graph.id);

    // Save graph metadata
    await this.saveGraphMetadata(graph);

    // Add to index; if this is the first graph, make it active (not a copy
    // still filling: it cannot be opened until it completes).
    await this.mutateIndex((index) => {
      index.graphs.push(graph.id);
      if (!index.activeGraphId && graph.status === 'active') {
        index.activeGraphId = graph.id;
      }
    });

    return graph;
  }

  /**
   * Get a graph by ID
   */
  async findById(id: string): Promise<Graph | null> {
    // Metadata is written atomically, so a reader no longer catches it half
    // written (#45). A read that still fails for any reason but a missing file
    // is tried once more: on Windows a rename can refuse a read for a moment
    // (EBUSY, EPERM). After that, `null` means no usable metadata; `exists`
    // says whether the graph is listed all the same.
    try {
      return new Graph(await this.loadGraphMetadata(id));
    } catch (error) {
      if (isMissingFile(error)) return null;
    }
    await new Promise((resolve) => setTimeout(resolve, METADATA_RETRY_MS));
    try {
      return new Graph(await this.loadGraphMetadata(id));
    } catch {
      return null;
    }
  }

  /**
   * Whether a graph is known to exist.
   *
   * `findById` answers `null` both for a graph that does not exist and for one
   * whose metadata could not be read, and the two mean different things to a
   * caller: a missing graph is a dangling reference, an unreadable one is
   * damaged. The index says which ids exist, so a caller can tell them apart.
   * One whose removal for good was begun does not, whatever is left of it.
   */
  async exists(id: string): Promise<boolean> {
    const index = await this.loadIndex();
    return index.graphs.includes(id) && !(await this.isBeingRemoved(id));
  }

  /**
   * What there is of a graph now. The list leaves out a copy still filling and
   * a graph whose record is damaged, so an id missing from it may still be a
   * graph: this tells which.
   */
  async standingOf(id: string): Promise<GraphStanding> {
    // Neo4j can hold any text as an id; one that is no folder's name is no graph's here.
    if (id === '' || id === '.' || id === '..' || path.basename(id) !== id) return 'absent';
    if (await this.wasRemoved(id)) return 'removed';
    const graph = await this.findById(id);
    if (graph) return graph.status === 'copying' || graph.status === 'deleted' ? graph.status : 'present';
    // Taken away while it was read.
    if (await this.wasRemoved(id)) return 'removed';
    // Its record is lost or damaged, but the index names it or its folder is there.
    if ((await this.loadIndex()).graphs.includes(id)) return 'damaged';
    const folder = await fs.promises.access(path.join(this.dataDir, 'graphs', id)).then(
      () => true,
      (error: unknown) => !isMissingFile(error)
    );
    return folder ? 'damaged' : 'absent';
  }

  /**
   * List all graphs
   */
  async findAll(options: GraphListOptions = {}): Promise<GraphListResult> {
    const { status, include, includeDeleted = false, limit = 50, offset = 0 } = options;
    const index = await this.loadIndex();

    const graphs: IGraph[] = [];
    for (const graphId of index.graphs) {
      if (include && !include(graphId)) {
        continue;
      }
      try {
        const metadata = await this.loadGraphMetadata(graphId);

        // Filter by status if specified. A copy still filling is listed only
        // when asked for by its status: it cannot be opened yet (#47). Nor can
        // a deleted graph, until it is restored (#167).
        if (
          status
            ? metadata.status !== status
            : metadata.status === 'copying' || (metadata.status === 'deleted' && !includeDeleted)
        ) {
          continue;
        }

        // What the list shows is what a graph read by id shows: the calendar
        // as far as it checks out, never the stored text a newer rule refuses
        // (an open text-direction control would reorder the graph's card).
        const { calendar: asStored, ...rest } = metadata;
        const calendar = storedCalendarSet(asStored);
        graphs.push(calendar ? { ...rest, calendar } : rest);
      } catch {
        // Skip graphs that can't be loaded
        continue;
      }
    }

    // Sort by updatedAt descending
    graphs.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());

    const total = graphs.length;
    const paginated = graphs.slice(offset, offset + limit);

    return { graphs: paginated, total };
  }

  /**
   * Read, change and write a graph's record (`graph.json`) as one step. Two
   * changes at once each read the record and wrote it back with only their
   * own: the counts a write refreshes put back the status of a graph deleted
   * meanwhile. `change` gives the new record, or null to leave it as it is.
   * `after` runs in the same step, once the record is written.
   */
  private changeRecord(
    id: string,
    change: (graph: Graph) => Graph | null,
    after?: (graph: Graph) => Promise<void>
  ): Promise<Graph | null> {
    return this.underRecordLock(id, async () => {
      const existing = await this.findById(id);
      const changed = existing && change(existing);
      if (!changed) return null;
      await this.writeRecord(changed);
      await after?.(changed);
      return changed;
    });
  }

  /** Run `work` once every change queued before it to the graph's record is done. */
  private underRecordLock<T>(id: string, work: () => Promise<T>): Promise<T> {
    // By file: every service has a repository of its own over the same graphs.
    return queued(recordQueues, path.resolve(this.getGraphMetadataPath(id)), work);
  }

  /**
   * Update a graph. `onlyIf` is asked of the graph as it is when the change is
   * made; null when it says no, or there is no such graph.
   */
  async update(id: string, updates: UpdateGraphData, onlyIf?: (graph: Graph) => boolean): Promise<Graph | null> {
    return this.changeRecord(id, (graph) => (onlyIf && !onlyIf(graph) ? null : graph.update(updates)));
  }

  /**
   * Soft delete a graph: it keeps its files, and `restore` brings it back. If
   * it was the active graph, `promoteActiveGraph` says which is active next.
   * False when it is not there, or deleted already.
   */
  async delete(id: string): Promise<boolean> {
    await this.requireIndex();
    // Remove from active if it was active; the next active graph is one
    // that can be opened (not a copy still filling, #47).
    let wasActive = false;
    const deleted = await this.changeRecord(
      id,
      (graph) => (graph.status === 'deleted' ? null : graph.update({ status: 'deleted' })),
      async () => {
        wasActive = await this.clearActive(id);
      }
    );
    if (!deleted) return false;
    this.versionRepository.forgetGraph?.(id);
    if (wasActive) await this.promoteActiveGraph(deleted.parentGraphId);

    return true;
  }

  /**
   * Bring a deleted graph back, with the status it had. It is the active graph
   * when there is none, as a graph created directly is. Null when there is no
   * deleted graph of this id.
   */
  async restore(id: string): Promise<Graph | null> {
    await this.requireIndex();
    return this.changeRecord(
      id,
      // A graph deleted before its status was recorded comes back active.
      (graph) => (graph.status === 'deleted' ? graph.update({ status: graph.deleted?.from ?? 'active' }) : null),
      (graph) => (graph.status === 'active' ? this.activateIfNone(id) : Promise.resolve())
    );
  }

  /**
   * Permanently delete a graph and all its data. For a graph people could
   * open, the live data, backups and exports go between the two steps
   * (`GraphService.deleteGraphPermanently`).
   */
  async hardDelete(id: string): Promise<boolean> {
    if (!(await this.beginRemoval(id))) return false;
    await this.finishRemoval(id);
    return true;
  }

  /**
   * The first step of a removal, and the one that cannot be undone: the
   * graph's folder is moved out of `graphs/` in one rename, so that a process
   * killed at any point leaves either the whole graph or none that can be
   * opened, and the next start finds what is left (`unfinishedRemovals`).
   * Throws `GraphInUseError` while something reads the graph whole. False
   * when there is no such graph.
   */
  async beginRemoval(id: string): Promise<boolean> {
    await this.requireIndex();
    beginCommit();
    const parentId = await this.underRecordLock(id, async () => {
      const existing = await this.findById(id);
      if (!existing) return false;
      closeForRemoval(id);
      try {
        await fs.promises.mkdir(path.join(this.dataDir, REMOVING_DIRECTORY), { recursive: true });
        await renameDirectory(path.join(this.dataDir, 'graphs', id), this.removingPath(id));
      } catch (error) {
        reopenGraph(id);
        throw error;
      }
      this.versionRepository.forgetGraph?.(id);
      return existing.parentGraphId ?? null;
    });
    if (parentId === false) return false;
    await syncDirectory(path.join(this.dataDir, 'graphs'));
    await syncDirectory(path.join(this.dataDir, REMOVING_DIRECTORY));
    await this.takeOffIndex(id, parentId ?? undefined);
    return true;
  }

  /** The last step of a removal: what is left of the graph goes, and with it the record that it was being removed. Can be done again. */
  async finishRemoval(id: string): Promise<void> {
    beginCommit();
    await this.takeOffIndex(id);
    // What people said about its suggested links goes with it.
    await removeSuggestionFeedback(this.dataDir, id);
    await fs.promises.rm(this.removingPath(id), { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }

  /** The removals a stopped process began and did not finish. */
  async unfinishedRemovals(): Promise<UnfinishedRemoval[]> {
    const entries = await fs.promises
      .readdir(path.join(this.dataDir, REMOVING_DIRECTORY), { withFileTypes: true })
      .catch((error: unknown) => {
        if (isMissingFile(error)) return [];
        throw error;
      });
    return Promise.all(
      entries
        .filter((entry) => entry.isDirectory())
        .map(async ({ name: id }) => {
          const record = await fs.promises
            .readFile(path.join(this.removingPath(id), 'graph.json'), 'utf-8')
            .then((content) => JSON.parse(content) as Partial<IGraph>)
            .catch(() => null);
          return { id, ...(typeof record?.name === 'string' ? { name: record.name } : {}) };
        })
    );
  }

  private removingPath(id: string): string {
    return path.join(this.dataDir, REMOVING_DIRECTORY, id);
  }

  private async isBeingRemoved(id: string): Promise<boolean> {
    return fs.promises.access(this.removingPath(id)).then(
      () => true,
      () => false
    );
  }

  /** Whether a graph of this id was removed for good, as far as is known: since the process started, or not to the end yet. */
  async wasRemoved(id: string): Promise<boolean> {
    return isGraphGone(id) || (await this.isBeingRemoved(id));
  }

  private async takeOffIndex(id: string, parentId?: string): Promise<void> {
    let wasActive = false;
    await this.mutateIndex((index) => {
      if (!index.graphs.includes(id) && index.activeGraphId !== id) return false;
      index.graphs = index.graphs.filter((gid) => gid !== id);
      if (index.activeGraphId === id) {
        wasActive = true;
        index.activeGraphId = null;
      }
    });
    if (wasActive) await this.promoteActiveGraph(parentId);
  }

  /** No graph is active if this one was; whether it was. */
  private async clearActive(id: string): Promise<boolean> {
    let wasActive = false;
    await this.mutateIndex((index) => {
      if (index.activeGraphId !== id) return false;
      wasActive = true;
      index.activeGraphId = null;
    });
    return wasActive;
  }

  private activateIfNone(id: string): Promise<void> {
    return this.mutateIndex((index) => {
      if (index.activeGraphId) return false;
      index.activeGraphId = id;
    });
  }

  /**
   * The active graph went: make another graph whose status is `active` the
   * active one, if there is one and nothing was made active meanwhile. A
   * branch's original comes first, then the graph changed last. Never a copy
   * still filling, nor an archived or deleted graph (#47): the next request
   * without X-Graph-Id would read and write it. (The app names it before a
   * delete by the same rule: `nextOpenGraph` in the frontend.)
   */
  private async promoteActiveGraph(parentId?: string): Promise<void> {
    const { graphs } = await this.findAll({ status: 'active', limit: Number.MAX_SAFE_INTEGER });
    const parent = graphs.find((graph) => graph.id === parentId);
    for (const { id } of parent ? [parent, ...graphs] : graphs) {
      // Judged as it is now: another deletion may have taken it since it was listed.
      const usable = await this.underRecordLock(id, async () => {
        if ((await this.findById(id))?.status !== 'active') return false;
        await this.activateIfNone(id);
        return true;
      });
      if (usable) return;
    }
  }

  /**
   * Get the currently active graph
   */
  async getActiveGraph(): Promise<Graph | null> {
    const index = await this.loadIndex();
    if (!index.activeGraphId) {
      return null;
    }
    return this.findById(index.activeGraphId);
  }

  /**
   * Set the active graph
   */
  async setActiveGraph(id: string): Promise<boolean> {
    return this.underRecordLock(id, async () => {
      const graph = await this.findById(id);
      if (!graph || graph.status !== 'active') return false;
      await this.mutateIndex((index) => {
        index.activeGraphId = id;
      });
      return true;
    });
  }

  /**
   * Make a graph that was filled while hidden (status `copying`) usable: it is
   * listed and opened from now on, and is the active graph when there is none,
   * as a graph created directly is.
   */
  async activate(id: string): Promise<Graph | null> {
    await this.requireIndex();
    return this.changeRecord(
      id,
      (graph) => (graph.status === 'copying' || graph.status === 'active' ? graph.update({ status: 'active' }) : null),
      () => this.activateIfNone(id)
    );
  }

  /**
   * Get version history for a graph
   */
  async getVersionHistory(graphId: string, limit = 50, offset = 0): Promise<{ versions: VersionRef[]; total: number }> {
    return this.versionRepository.getVersionHistory(graphId, limit, offset);
  }

  /**
   * Get a specific version
   */
  async getVersion(graphId: string, version: number): Promise<VersionRef | null> {
    return this.versionRepository.getVersionRef(graphId, version);
  }

  /** Name a version (or clear its name with null). See VersionRef.label. */
  async setVersionLabel(graphId: string, version: number, label: string | null): Promise<void> {
    return this.versionRepository.setVersionLabel(graphId, version, label);
  }

  /**
   * Get the latest version of a graph, or null when it has no versions.
   */
  async getLatestVersion(graphId: string): Promise<VersionRef | null> {
    return this.versionRepository.getLatestVersion(graphId);
  }

  /** The ids of one kind of entity the graph's head names. */
  async getHeadIds(graphId: string, type: EntityType): Promise<string[]> {
    return this.versionRepository.getHeadIds(graphId, type);
  }

  /**
   * Some entities' data at the graph's head version, by id (absent ids are
   * omitted). For describing a write in Version history.
   */
  async getHeadEntities(
    graphId: string,
    type: EntityType,
    ids: string[],
    options: { strict?: boolean; lost?: string[] } = {}
  ): Promise<Record<string, Record<string, unknown>>> {
    return this.versionRepository.getHeadEntities(graphId, type, ids, options);
  }

  /** What the history has of records whose object at the head is lost (`VersionRepository.findOlderRecords`). */
  async findOlderRecords(...args: Parameters<VersionRepository['findOlderRecords']>): Promise<Map<string, LostRecord>> {
    return this.versionRepository.findOlderRecords(...args);
  }

  /**
   * Rollback to a specific version
   */
  async rollback(graphId: string, version: number, userId?: string): Promise<VersionRef> {
    const calendarChange = await this.calendarChangeBackTo(graphId, version);
    const versionRef = calendarChange
      ? await this.versionRepository.rollback(graphId, version, userId, { calendarChange })
      : await this.versionRepository.rollback(graphId, version, userId);

    // Rollback commits a new tree directly through the version repository, so
    // the metadata recompute in `commitChanges` does not run. Without this the
    // graph's counts keep describing the pre-rollback head, which the export
    // entity-count trigger reads.
    await this.refreshMetadata(graphId, undefined, calendarChange);

    return versionRef;
  }

  /**
   * The graph's calendars as they were at one of its versions: what the first
   * later version that changed them found, or, when none did, those it has.
   */
  async calendarAt(graphId: string, version: number): Promise<WorldCalendarSet | null> {
    // Read before the versions: a change that lands in between is among them.
    const now = (await this.findById(graphId))?.calendar ?? null;
    const latest = await this.versionRepository.getLatestVersion(graphId);
    if (!latest) return now;
    // The head's own change is recorded a moment before the graph's record says so.
    if (latest.version <= version) return latest.calendarChange ? (latest.calendarChange.after ?? null) : now;
    const { versions } = await this.versionRepository.getVersionHistory(graphId, latest.version - version);
    let first: VersionRef | undefined;
    for (const ref of versions) {
      if (ref.version > version && ref.calendarChange && !(first && first.version < ref.version)) first = ref;
    }
    return first ? (first.calendarChange!.before ?? null) : now;
  }

  /** What restoring a version does to the graph's calendars; undefined when they stay as they are. */
  private async calendarChangeBackTo(graphId: string, version: number): Promise<CalendarChange | undefined> {
    const before = (await this.findById(graphId))?.calendar ?? null;
    const after = await this.calendarAt(graphId, version);
    return sameCalendarSet(before, after) ? undefined : { before, after };
  }

  /**
   * Commit changes to a graph
   */
  async commitChanges(
    graphId: string,
    changes: EntityChanges,
    operation: VersionOperation,
    description?: string,
    userId?: string,
    mergeParent?: MergeParent,
    expectedParentVersion?: number | null,
    control?: CommitControl
  ): Promise<VersionRef> {
    // A request that timed out records no version.
    checkpoint();
    // The head this commit follows, as kept in memory: the summary of it is
    // advanced without reading it again, nor displacing the new head (#46).
    const before = await this.versionRepository.getHeadTree(graphId).catch(() => null);
    // Commit to version repository. Optional arguments are forwarded only when
    // present so a linear commit keeps its existing five-argument call shape
    // (and a merge parent is never recorded as `undefined`).
    const versionRef =
      mergeParent !== undefined || expectedParentVersion !== undefined || control !== undefined
        ? await this.versionRepository.commit(
            graphId,
            changes,
            operation,
            description,
            userId,
            mergeParent,
            expectedParentVersion,
            ...(control ? ([control] as const) : [])
          )
        : await this.versionRepository.commit(graphId, changes, operation, description, userId);

    // Update graph metadata. The version is recorded by now, so the metadata
    // is part of the same write: a timeout that arrives meanwhile waits for it
    // rather than answering 408 over a version that stays.
    await commitSection(() => this.refreshMetadata(graphId, before ?? undefined, control?.calendarChange));

    return versionRef;
  }

  /**
   * Bring the graph's metadata up to its head. One graph's refreshes run one
   * after another, and each describes the head as it is when it runs, not the
   * tree of the commit that asked: two commits finishing out of order would
   * otherwise leave the metadata of the earlier one.
   */
  private refreshMetadata(graphId: string, known?: KnownTree, changed?: CalendarChange): Promise<void> {
    return queued(metadataQueues, path.resolve(this.getSummaryPath(graphId)), async () => {
      if (!(await this.findById(graphId))) return;
      const latest = await this.versionRepository.getLatestVersion(graphId);
      const reckoned =
        (latest ? await this.advanceMetadata(graphId, latest.treeHash, known) : undefined) ??
        (await this.recount(graphId));
      // The calendars a version changed are kept with the counts, in one write.
      // `changed` is the asking commit's, should another have become the head since.
      await this.storeMetadata(graphId, reckoned, latest?.calendarChange ?? changed);
    });
  }

  /**
   * Bring the graph's metadata up to its head if it describes another: a
   * process killed between recording a version and refreshing the metadata
   * left the counts of the version before, or its calendars. True when it had to.
   */
  async repairMetadata(graphId: string): Promise<boolean> {
    const graph = await this.findById(graphId);
    const latest = graph ? await this.versionRepository.getLatestVersion(graphId) : null;
    if (!graph || !latest) return false;
    if (latest.calendarChange && !sameCalendarSet(graph.calendar, latest.calendarChange.after)) {
      await this.refreshMetadata(graphId);
      return true;
    }
    if (graph.metadata.headTree === latest.treeHash) return false;
    if (graph.metadata.headTree === undefined) {
      // Kept by an older release, which did not say of which tree: compared by its counts.
      const tree = await this.versionRepository.getTree(graphId, latest.treeHash);
      const { eventCount, arcCount, relationshipCount, pressureCount } = graph.metadata;
      if (
        eventCount === Object.keys(tree.events).length &&
        arcCount === Object.keys(tree.arcs).length &&
        relationshipCount === Object.keys(tree.relationships).length &&
        pressureCount === Object.keys(tree.pressures).length
      ) {
        return false;
      }
    }
    await this.refreshMetadata(graphId);
    return true;
  }

  /**
   * The metadata of the tree `headTree`, from the summary kept for an earlier
   * one: only the events whose object differs between the two trees are read,
   * the one before to take its part out and the one after to put its part in,
   * so an edit or delete costs what it changed, not what the graph holds
   * (#46). An event whose object cannot be read is noted as unread, and tried
   * again at the next refresh, rather than costing every later commit a
   * recount. Undefined (the caller recounts) when there is no summary, it does
   * not add up for the tree it is labelled with, that tree or an event it would
   * take out cannot be read, or so much changed that a recount reads less.
   * `known` is a tree already in hand (the head a commit followed), used when
   * it is the one the summary describes; any other is read without displacing
   * the kept head.
   */
  private async advanceMetadata(graphId: string, headTree: string, known?: KnownTree): Promise<Reckoned | undefined> {
    try {
      const kept = await this.loadSummary(graphId);
      if (!kept) return undefined;
      // Not kept: under overlapping commits this can lag the head a commit has just stored.
      const after = await this.versionRepository.getTree(graphId, headTree, { keep: false });
      const before =
        known?.hash === kept.headTree
          ? known.tree
          : await this.versionRepository.getTree(graphId, kept.headTree, { keep: false });
      // A summary of every event its tree names, or none to start from; each
      // unread event one that tree names, with the object it could not read.
      if (kept.events !== Object.keys(before.events).length) return undefined;
      for (const id of Object.keys(kept.unread)) if (own(before.events, id) !== own(kept.unread, id)) return undefined;
      const changed = new Set<string>();
      for (const id of Object.keys(before.events))
        if (own(before.events, id) !== own(after.events, id)) changed.add(id);
      for (const id of Object.keys(after.events)) if (own(before.events, id) !== own(after.events, id)) changed.add(id);
      // The unread events this commit left alone, read again: one that could not be read for a moment is read now.
      const retried = Object.keys(kept.unread).filter((id) => !changed.has(id));
      // Up to two reads per changed event and one per unread one, against one per event for a recount.
      if (changed.size * 2 + retried.length > Object.keys(after.events).length) return undefined;

      const summary: MetadataSummary = {
        v: SUMMARY_VERSION,
        headTree,
        events: kept.events,
        actors: { ...kept.actors },
        moments: { ...kept.moments },
        unread: { ...kept.unread },
      };
      // Null, rather than a throw, when an object cannot be read.
      const read = (hash: string) => this.versionRepository.getObject(graphId, hash).catch(() => null);
      for (const id of changed) {
        const was = own(before.events, id);
        const now = own(after.events, id);
        if (was !== undefined) {
          const unread = own(kept.unread, id);
          if (unread !== undefined) {
            // Unread, so it gave no actor or moment: only its count goes.
            if (unread !== was) return undefined;
            summary.events -= 1;
            delete summary.unread[id];
          } else {
            // Its part must be taken out, so it must be read.
            const object = await read(was);
            if (!object || !contribute(summary, object.data, -1)) return undefined;
          }
        }
        if (now !== undefined) {
          const object = await read(now);
          if (object) {
            if (!contribute(summary, object.data, 1)) return undefined;
          } else {
            summary.events += 1;
            setOwn(summary.unread, id, now);
          }
        }
      }
      for (const id of retried) {
        const hash = own(after.events, id);
        // The tree still names it, with the object the summary could not read.
        if (hash === undefined || hash !== own(kept.unread, id)) return undefined;
        const object = await read(hash);
        if (!object) continue;
        delete summary.unread[id];
        if (!contribute(summary, object.data, 1, false)) return undefined;
      }
      if (summary.events !== Object.keys(after.events).length || !addsUp(summary)) return undefined;
      return { metadata: metadataOf(summary, after), summary };
    } catch {
      // A tree since collected, a summary that does not parse as moments: recount.
      return undefined;
    }
  }

  /**
   * Get the full data for a graph at a specific version
   */
  async checkout(
    graphId: string,
    version?: number,
    /** `strict`: a tree entry whose object cannot be read (any, or those a predicate names) throws, rather than being left out. */
    options: ResolveOptions = {}
  ): Promise<ResolvedGraphData> {
    // Options are forwarded only when given, so a plain checkout keeps its two-argument call.
    const read = (at: number): Promise<ResolvedGraphData> =>
      options.strict || options.unreadable
        ? this.versionRepository.checkout(graphId, at, options)
        : this.versionRepository.checkout(graphId, at);
    if (version !== undefined) {
      return read(version);
    }

    // Get latest version
    const latest = await this.versionRepository.getLatestVersion(graphId);
    if (!latest) {
      return {
        events: {},
        arcs: {},
        relationships: {},
        pressures: {},
      };
    }

    return read(latest.version);
  }

  /**
   * The head's entities that `selection` names, resolved as `checkout`
   * resolves them (same `strict` and `missing` rules) and nothing else: the
   * objects read, and the time taken, follow the selection, not the graph.
   */
  async checkoutSelected(
    graphId: string,
    selection: TreeSelection,
    options: ResolveOptions = {},
    /** The version to read; the head when left out. */
    version?: number
  ): Promise<ResolvedGraphData> {
    const at = version ?? (await this.versionRepository.getLatestVersion(graphId))?.version;
    if (at === undefined) return { events: {}, arcs: {}, relationships: {}, pressures: {} };
    return this.versionRepository.checkoutSelected(graphId, at, selection, options);
  }

  /** The tree of one version (what it names, by object hash), or null when it cannot be read. No objects are read. */
  async getTreeAt(graphId: string, version: number): Promise<TreeObject | null> {
    try {
      const ref = await this.versionRepository.getVersionRef(graphId, version);
      return ref ? await this.versionRepository.getTree(graphId, ref.treeHash, { keep: false }) : null;
    } catch {
      return null;
    }
  }

  /**
   * One version whole, reading only the objects `held` does not have yet (by
   * hash; what is read is added to it). A branch shares nearly all of its
   * objects with its parent, so comparing the two costs one graph and the
   * differences. Strict: an entity whose object cannot be read throws, since a
   * merge would take it for a deleted one.
   */
  async checkoutSharing(
    graphId: string,
    version: number,
    held: Map<string, Record<string, unknown>>
  ): Promise<ResolvedGraphData> {
    const ref = await this.versionRepository.getVersionRef(graphId, version);
    if (!ref) throw new NotFoundError(`Version ${version} not found for graph ${graphId}`, 'Version', String(version));
    const tree = await this.versionRepository.getTree(graphId, ref.treeHash, { keep: false });
    const kinds = ['events', 'arcs', 'relationships', 'pressures'] as const;
    const selection: TreeSelection = {};
    for (const kind of kinds) {
      selection[kind] = Object.keys(tree[kind]).filter((id) => !held.has(tree[kind][id]));
    }
    const read = await this.versionRepository.checkoutSelected(graphId, version, selection, { strict: true });
    const whole: ResolvedGraphData = { events: {}, arcs: {}, relationships: {}, pressures: {} };
    for (const kind of kinds) {
      for (const [id, hash] of Object.entries(tree[kind])) {
        const data = held.get(hash) ?? read[kind][id];
        whole[kind][id] = data;
        held.set(hash, data);
      }
    }
    return whole;
  }

  /** The head's hash and data, kept between reads (see `VersionRepository.readHead`); null with no version. Read-only. */
  async readHead(graphId: string): Promise<{ hash: string; data: ResolvedGraphData } | null> {
    return this.versionRepository.readHead(graphId);
  }

  /** How many entities of each kind the head names (no objects are read). */
  async getHeadCounts(
    graphId: string
  ): Promise<{ events: number; arcs: number; relationships: number; pressures: number }> {
    return this.versionRepository.getHeadCounts(graphId);
  }

  /**
   * Branch a graph, from its newest version or from `version`. That version is
   * the branch's branch point, and its content the branch's first version, so
   * a later merge starts from it (`services/mergeHistory.ts`).
   *
   * The branch gets a new id unless one is given (for a request that can be
   * sent again); whatever a stopped try left under that id, which no list
   * names, is removed first. A try that fails or runs out of time leaves
   * nothing. With `fill` the branch is made hidden, for a caller that fills
   * it, and may give up, before anyone sees it; that caller removes it.
   */
  async branch(
    sourceGraphId: string,
    name: string,
    description?: string,
    version?: number,
    id?: string,
    fill?: BranchFill
  ): Promise<Graph> {
    await this.requireIndex();
    const source = await this.findById(sourceGraphId);
    if (!source) {
      throw new Error(`Source graph not found: ${sourceGraphId}`);
    }

    // Record the fork point before copying anything. It is a real version in the
    // source graph's version repository, not the graph metadata's `version`
    // counter (which also advances on metadata-only updates). Reading the head
    // first and checking out that exact version makes the branch's initial tree
    // identical to the recorded fork point even if the source advances while the
    // branch is being created.
    const forkVersion =
      version === undefined
        ? await this.versionRepository.getLatestVersion(sourceGraphId)
        : await this.versionRepository.getVersionRef(sourceGraphId, version);
    if (version !== undefined && !forkVersion) {
      throw new NotFoundError(`Version ${version} not found`, 'Version', String(version));
    }

    // Create new graph with branch metadata. `null` means the source had no
    // versions, i.e. there is no fork point to recover.
    const branched = source.branch(
      name,
      description,
      forkVersion ? forkVersion.version : null,
      // Of that version, as its dates are: the source may have been given another since.
      forkVersion ? await this.calendarAt(sourceGraphId, forkVersion.version) : undefined,
      id
    );
    const branchGraph = fill ? branched.update({ status: 'copying' }) : branched;

    // Copy the state at the recorded fork point, read before anything is
    // written. Strictly: a record left out because it cannot be read would be
    // missing from the branch, and a later merge would take it for deleted.
    const sourceData = await this.checkout(sourceGraphId, forkVersion?.version, { strict: true });

    // Initialize version storage
    checkpoint();
    if (id !== undefined && !(await this.exists(id))) await this.versionRepository.clearUnlisted(id);
    try {
      await this.writeBranch(branchGraph, source, sourceData, forkVersion, fill);
    } catch (error) {
      // Unlisted, so nobody can have opened it. Listed, it is whole, or hidden and its caller's to remove.
      const listed = await this.exists(branchGraph.id).catch(() => true);
      if (!listed) await this.versionRepository.clearUnlisted(branchGraph.id).catch(() => undefined);
      throw error;
    }

    // Update metadata
    await this.refreshMetadata(branchGraph.id);

    return (await this.findById(branchGraph.id)) ?? branchGraph;
  }

  /**
   * Write a branch: its first version, its record and, last, its place in the
   * list of graphs. A hidden one (`fill`) is listed first, so that a stopped
   * server's next start finds it and removes it.
   */
  private async writeBranch(
    branchGraph: Graph,
    source: Graph,
    sourceData: ResolvedGraphData,
    forkVersion: VersionRef | null,
    fill?: BranchFill
  ): Promise<void> {
    if (fill) await this.list(branchGraph);
    await this.versionRepository.initializeGraph(branchGraph.id);
    if (forkVersion) await this.versionRepository.shareObjects(source.id, forkVersion.version, branchGraph.id);

    const changes: EntityChanges = {
      added: [],
      modified: [],
      deleted: [],
    };

    // Add all entities from source
    for (const [id, data] of Object.entries(sourceData.events)) {
      changes.added.push({ type: 'event', id, data });
    }
    for (const [id, data] of Object.entries(sourceData.arcs)) {
      changes.added.push({ type: 'arc', id, data });
    }
    for (const [id, data] of Object.entries(sourceData.relationships)) {
      changes.added.push({ type: 'relationship', id, data });
    }
    for (const [id, data] of Object.entries(sourceData.pressures)) {
      changes.added.push({ type: 'pressure', id, data });
    }

    // Commit the initial state
    if (changes.added.length > 0) {
      await this.versionRepository.commit(
        branchGraph.id,
        changes,
        'branch',
        `Branched from ${source.name}`,
        undefined,
        undefined,
        undefined,
        fill && { onProgress: fill.onProgress }
      );
    }

    if (!fill) await this.list(branchGraph);
  }

  /** Give a new graph its record and its place in the list of graphs. */
  private async list(graph: Graph): Promise<void> {
    await this.saveGraphMetadata(graph);
    await this.mutateIndex((index) => {
      index.graphs.push(graph.id);
    });
  }

  /**
   * Calculate metadata for a graph based on current state
   */
  async calculateMetadata(graphId: string): Promise<GraphMetadata> {
    return (await this.recount(graphId)).metadata;
  }

  /**
   * The metadata from every event in the head, and the summary of them that
   * later commits advance. It stores neither: the caller decides whether to
   * keep them (`calculateMetadata` does not, so comparing kept metadata with
   * it cannot repair the summary being compared).
   */
  private async recount(graphId: string): Promise<Reckoned> {
    const latest = await this.versionRepository.getLatestVersion(graphId);
    if (!latest) return { metadata: metadataOf(emptySummary(''), emptyTree, false) };
    // That very version, so the summary describes the tree it is labelled
    // with; only its events are read, the other kinds are counted from it.
    const tree = await this.versionRepository.getTree(graphId, latest.treeHash);
    const unreadable: UnreadableRecord[] = [];
    const data = await this.versionRepository.checkoutSelected(
      graphId,
      latest.version,
      { events: 'all' },
      { unreadable }
    );

    const summary = emptySummary(latest.treeHash);
    for (const event of Object.values(data.events)) contribute(summary, event as Record<string, unknown>, 1);
    // An event that could not be read (for a moment, or for good) is in the
    // count but not in the actors or range. The summary notes it as unread,
    // with the object it could not read, and the next refresh reads it again:
    // a moment's read error cannot drop an actor for good, and an object lost
    // for good costs each later commit one lookup, not a recount (the version
    // store indexes its packs, so a hash in none of them reads no pack again).
    for (const { type, id } of unreadable) {
      if (type !== 'event') continue;
      const hash = own(tree.events, id);
      // Both reads are of one version, so this should not happen; if it does, keep
      // no summary, and the next commit counts again.
      if (hash === undefined) return { metadata: metadataOf(summary, tree) };
      summary.events += 1;
      setOwn(summary.unread, id, hash);
    }
    return { metadata: metadataOf(summary, tree), summary };
  }

  /** Keep reckoned metadata: in the graph's record, and its summary beside it. */
  private async storeMetadata(graphId: string, reckoned: Reckoned, calendars?: CalendarChange): Promise<void> {
    await this.update(graphId, { metadata: reckoned.metadata, ...(calendars ? { calendar: calendars.after } : {}) });
    if (reckoned.summary) await this.saveSummary(graphId, reckoned.summary);
  }

  private getSummaryPath(graphId: string): string {
    return path.join(this.dataDir, 'graphs', graphId, 'metadata-summary.json');
  }

  /** The kept summary, or undefined when there is none or it is not one. */
  private async loadSummary(graphId: string): Promise<MetadataSummary | undefined> {
    try {
      const parsed = JSON.parse(await fs.promises.readFile(this.getSummaryPath(graphId), 'utf-8')) as unknown;
      return isMetadataSummary(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Best effort: the summary only saves a recount, so a write that fails
   * costs the next commit one. It never creates the graph's directory, so a
   * graph deleted meanwhile is not brought back.
   */
  private async saveSummary(graphId: string, summary: MetadataSummary): Promise<void> {
    await writeFileAtomically(this.getSummaryPath(graphId), JSON.stringify(summary)).catch(() => undefined);
  }

  /**
   * Run garbage collection on a graph
   */
  async gc(graphId: string): Promise<{ removedObjects: number; freedBytes: number }> {
    return this.versionRepository.gc(graphId);
  }

  /**
   * What the graph takes on disk. It asks for the size of each file and reads
   * none. `live` names the files of its live store, under the data directory.
   */
  async getStorage(graphId: string, live: string[] = []): Promise<GraphStorage> {
    const none = (): StorageUse => ({ files: 0, bytes: 0 });
    const parts = { objects: none(), versions: none(), packs: none(), live: none(), other: none() };
    let sharedBytes = 0;
    const add = async (part: StorageUse, file: string): Promise<void> => {
      // One removed since it was listed (packed, a temporary file) is not counted.
      const stat = await fs.promises.stat(file).catch(() => null);
      if (!stat?.isFile()) return;
      // Small files take a whole block; Windows does not say how many.
      const bytes = stat.blocks === undefined ? stat.size : stat.blocks * 512;
      part.files += 1;
      part.bytes += bytes;
      if (stat.nlink > 1) sharedBytes += bytes;
    };
    const graphDir = path.join(this.dataDir, 'graphs', graphId);
    for (const [part, dir] of [
      [parts.objects, path.join(graphDir, 'objects')],
      [parts.versions, path.join(graphDir, 'versions')],
      [parts.packs, path.join(graphDir, 'packs')],
      [parts.other, graphDir],
    ] as const) {
      const files = await fs.promises.readdir(dir).catch((error: unknown) => {
        if (isMissingFile(error)) return [];
        throw error;
      });
      for (let i = 0; i < files.length; i += 100) {
        await Promise.all(files.slice(i, i + 100).map((file) => add(part, path.join(dir, file))));
      }
    }
    for (const file of live) await add(parts.live, path.join(this.dataDir, file));

    const all = Object.values(parts);
    return {
      files: all.reduce((sum, part) => sum + part.files, 0),
      bytes: all.reduce((sum, part) => sum + part.bytes, 0),
      sharedBytes,
      parts,
    };
  }

  // Private helper methods

  private getGraphMetadataPath(graphId: string): string {
    return path.join(this.dataDir, 'graphs', graphId, 'graph.json');
  }

  private async loadGraphMetadata(graphId: string): Promise<IGraph> {
    const metadataPath = this.getGraphMetadataPath(graphId);
    const content = await fs.promises.readFile(metadataPath, 'utf-8');
    try {
      return JSON.parse(content) as IGraph;
    } catch {
      // Both callers treat any throw as "metadata unusable" (findById returns
      // null, findAll skips the graph), so a descriptive error is as good as
      // the raw SyntaxError and names the file that is malformed.
      throw new Error(`Graph metadata is not valid JSON: ${metadataPath}`);
    }
  }

  /** Save the record of a new graph, making its folder. */
  private async saveGraphMetadata(graph: Graph): Promise<void> {
    beginCommit();
    await fs.promises.mkdir(path.join(this.dataDir, 'graphs', graph.id), { recursive: true });
    await this.writeRecord(graph);
  }

  /** Write a graph's record into the folder it has: one removed meanwhile is not made again. */
  private async writeRecord(graph: Graph): Promise<void> {
    beginCommit();
    const metadataPath = this.getGraphMetadataPath(graph.id);
    // As stored: a calendar field a newer rule refuses is kept on disk, not dropped by an unrelated edit.
    // Atomically: a reader that caught the file half written reported the graph missing (#45).
    await writeFileAtomically(metadataPath, JSON.stringify(graph.toStoredJSON(), null, 2));
  }

  /** Whether any graph's own file is on disk, listed or not. */
  private async hasGraphsOnDisk(): Promise<boolean> {
    const entries = await fs.promises
      .readdir(path.dirname(this.graphsIndexPath), { withFileTypes: true })
      .catch((error: unknown) => {
        if (isMissingFile(error)) return [];
        throw error;
      });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const found = await fs.promises.access(this.getGraphMetadataPath(entry.name)).then(
        () => true,
        () => false
      );
      if (found) return true;
    }
    return false;
  }

  /**
   * The index, or an empty one when there is none yet (no index and no graphs:
   * one missing beside graphs was lost). A lost one, and a failure to read or
   * parse it, is thrown, never read as an empty one: a reader would say there
   * are no graphs while every one is on disk, and a change made on top would
   * write back an index holding only that change.
   */
  private async loadIndex(): Promise<GraphIndex> {
    let content: string;
    try {
      content = await fs.promises.readFile(this.graphsIndexPath, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (!(await this.hasGraphsOnDisk())) return { graphs: [], activeGraphId: null };
      throw this.indexUnusable('the file is missing');
    }
    // Only `saveIndex` writes the index, atomically, so an unreadable one was
    // damaged by hand or by the disk.
    let reason = 'it is not a graph index';
    try {
      const parsed = JSON.parse(content) as Partial<GraphIndex> | null;
      if (Array.isArray(parsed?.graphs) && parsed.graphs.every((id) => typeof id === 'string')) {
        return { graphs: parsed.graphs, activeGraphId: parsed.activeGraphId ?? null };
      }
    } catch (error) {
      reason = (error as Error).message;
    }
    throw this.indexUnusable(reason);
  }

  private indexUnusable(reason: string): DataCorruptionError {
    return new DataCorruptionError(
      `The graph index ${this.graphsIndexPath} cannot be read: ${reason}. The graphs are still on disk; restart the server to rebuild the index from them.`,
      this.graphsIndexPath,
      'graph-index'
    );
  }

  /** Atomically, so a reader never sees half an index (which `loadIndex` would refuse as damaged). */
  private async saveIndex(index: GraphIndex): Promise<void> {
    await writeFileAtomically(this.graphsIndexPath, JSON.stringify(index, null, 2));
  }

  /**
   * Read, change and write the index as one step. Two graphs created at once
   * (an agent's parallel tool calls) each read the index and wrote it back with
   * only their own graph added, so one of them vanished from the list. The
   * changes now run one after another. This is a lock within the process,
   * which is what the single-replica deployment the store requires allows.
   * `change` returns `false` when it changed nothing, so nothing is written.
   */
  private mutateIndex(change: (index: GraphIndex) => boolean | void): Promise<void> {
    return this.underIndexLock(async () => {
      beginCommit();
      const index = await this.loadIndex();
      if (change(index) === false) return;
      await this.saveIndex(index);
    });
  }

  /** Run `work` once every index change queued before it is done. */
  private underIndexLock(work: () => Promise<void>): Promise<void> {
    // Keyed by file, not by repository: GraphService, ImportService and the
    // container each make their own repository over the same index.
    const key = path.resolve(this.graphsIndexPath);
    return queued(indexQueues, key, work);
  }
}

/**
 * What a graph's metadata is reckoned from, kept beside it in
 * `metadata-summary.json` for the tree it describes: how many events each
 * actor has, and how many fall at each moment (an `AxisTime`, as a decimal
 * string), so removing an event can tell whether it was an actor's last or
 * the earliest. An event whose object could not be read is counted in
 * `events` and listed in `unread` with that object's hash; it gives no actor
 * or moment, as a recount that cannot read it gives none, and each refresh
 * reads it again. Internal: it is never sent or exported. `v` changes whenever
 * what an event contributes does, so a summary from older rules is recounted.
 */
interface MetadataSummary {
  v: number;
  headTree: string;
  events: number;
  actors: Record<string, number>;
  moments: Record<string, number>;
  /** The events that could not be read, by id, with the object each tree entry names. */
  unread: Record<string, string>;
}

/**
 * Bump when what an event contributes changes: its actor rule, or how
 * `toAxisTime` reads a timestamp. 2: unread events are listed.
 */
const SUMMARY_VERSION = 2;

/** A tree and its hash. */
interface KnownTree {
  hash: string;
  tree: { events: Record<string, string> };
}

interface Reckoned {
  metadata: GraphMetadata;
  /** Absent when it could not describe every event of a tree: nothing is kept then. */
  summary?: MetadataSummary;
}

/** The queue of metadata refreshes for each graph, shared by every repository in the process. */
const metadataQueues = new Map<string, Promise<unknown>>();

const emptyTree = { events: {}, arcs: {}, relationships: {}, pressures: {} };

function emptySummary(headTree: string): MetadataSummary {
  return { v: SUMMARY_VERSION, headTree, events: 0, actors: {}, moments: {}, unread: {} };
}

function isCountMap(value: unknown, key: (k: string) => boolean = () => true): value is Record<string, number> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.entries(value).every(([k, n]) => key(k) && Number.isSafeInteger(n) && (n as number) > 0)
  );
}

/** A decimal integer on the axis, as `contribute` writes a moment. */
function isMomentKey(key: string): boolean {
  return /^-?(0|[1-9]\d*)$/.test(key) && inAxisRange(BigInt(key));
}

/** A tree object's hash (sha256, hex). */
const HASH = /^[0-9a-f]{64}$/;

function isMetadataSummary(value: unknown): value is MetadataSummary {
  const summary = value as Partial<MetadataSummary> | null;
  return (
    typeof summary === 'object' &&
    summary !== null &&
    summary.v === SUMMARY_VERSION &&
    // A tree's hash (sha256, hex): the label is read as a path, so nothing else.
    typeof summary.headTree === 'string' &&
    HASH.test(summary.headTree) &&
    Number.isSafeInteger(summary.events) &&
    (summary.events as number) >= 0 &&
    isCountMap(summary.actors) &&
    isCountMap(summary.moments, isMomentKey) &&
    isHashMap(summary.unread) &&
    addsUp(summary as MetadataSummary)
  );
}

function isHashMap(value: unknown): value is Record<string, string> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((hash) => typeof hash === 'string' && HASH.test(hash))
  );
}

/** No more events credited to actors, or to moments, than there are events read. */
function addsUp(summary: MetadataSummary): boolean {
  const total = (counts: Record<string, number>) => Object.values(counts).reduce((a, b) => a + b, 0);
  const read = summary.events - Object.keys(summary.unread).length;
  return read >= 0 && total(summary.actors) <= read && total(summary.moments) <= read;
}

/** A record's own value at `key`: never one inherited, such as `__proto__`'s. */
function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

/** Set a record's own value at `key`, as `bump` does: an id named `__proto__` is a key like any other. */
function setOwn<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, { value, writable: true, enumerable: true, configurable: true });
}

/** Add one to a count, or take one away; false when there was none to take. */
function bump(counts: Record<string, number>, key: string, sign: 1 | -1): boolean {
  const next = (Object.prototype.hasOwnProperty.call(counts, key) ? counts[key] : 0) + sign;
  if (next < 0) return false;
  if (next === 0) delete counts[key];
  // Defined, not assigned: an actor named `__proto__` is a count like any other.
  else setOwn(counts, key, next);
  return true;
}

/**
 * Put an event's part in the summary (`sign` 1) or take it out (-1). False
 * when the summary had no such part to take out: it did not describe the tree
 * it was labelled with. An actor or timestamp that is not text (which the
 * Event model never stores) contributes nothing. `counted` false: the event is
 * in the count already (it was unread), so only its actor and moment go in.
 */
function contribute(summary: MetadataSummary, event: Record<string, unknown>, sign: 1 | -1, counted = true): boolean {
  if (counted) summary.events += sign;
  if (summary.events < 0) return false;
  const actor = event.actor;
  if (typeof actor === 'string' && actor && !bump(summary.actors, actor, sign)) return false;
  const timestamp = event.timestamp;
  // Exactly, on the axis: moments beyond a Date's range are read as they are written.
  const at = typeof timestamp === 'string' && timestamp ? toAxisTime(timestamp) : null;
  if (at !== null && !bump(summary.moments, at.toString(), sign)) return false;
  return true;
}

/**
 * The metadata a summary gives. Every count is what the tree names, so an
 * entity whose object cannot be read is counted the same whichever way the
 * metadata was reached.
 */
function metadataOf(
  summary: MetadataSummary,
  tree: { events: object; arcs: object; relationships: object; pressures: object },
  labelled = true
): GraphMetadata {
  let temporalRange: GraphMetadata['temporalRange'] = undefined;
  const moments = Object.keys(summary.moments).map((m) => BigInt(m));
  if (moments.length > 0) {
    const earliest = moments.reduce((a, b) => (b < a ? b : a));
    const latest = moments.reduce((a, b) => (b > a ? b : a));
    temporalRange = { start: isoOfAxisTime(earliest), end: isoOfAxisTime(latest) };
  }
  return {
    eventCount: Object.keys(tree.events).length,
    arcCount: Object.keys(tree.arcs).length,
    relationshipCount: Object.keys(tree.relationships).length,
    pressureCount: Object.keys(tree.pressures).length,
    temporalRange,
    actors: Object.keys(summary.actors).sort(),
    ...(labelled ? { headTree: summary.headTree } : {}),
  };
}

/** How long `findById` waits before its one retry of a read that failed. */
const METADATA_RETRY_MS = 25;

/** No file at the path: ENOTDIR when a part of it is a file (an id such as `index.json`). */
function isMissingFile(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Run `work` once everything queued under `key` before it is done. Work that
 * fails does not hold up what is queued after it, and the last in a queue
 * lets the key go.
 */
function queued<T>(queues: Map<string, Promise<unknown>>, key: string, work: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(work);
  const settled = run.catch(() => undefined);
  queues.set(key, settled);
  void settled.then(() => {
    if (queues.get(key) === settled) queues.delete(key);
  });
  return run;
}

/** On Windows a folder with a file open in it cannot be moved for a moment (EPERM, EBUSY, EACCES); it is retried briefly. */
async function renameDirectory(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fs.promises.rename(from, to);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (attempt >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
}

/** The queue of changes to each graph's record, shared by every repository in the process. */
const recordQueues = new Map<string, Promise<unknown>>();

/** The queue of changes to each index file, shared by every repository in the process. */
const indexQueues = new Map<string, Promise<unknown>>();

interface GraphIndex {
  graphs: string[];
  activeGraphId: string | null;
}
