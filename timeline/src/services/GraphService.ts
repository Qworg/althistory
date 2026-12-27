/**
 * Graph Service for business logic around multi-graph management
 */

import { createHash } from 'crypto';
import { assertSafeGraphId, GRAPHS_LIVE_DIRECTORY } from '../utils/GraphContextStore';
import { syncedSidecarPath } from '../utils/LocalGraphStore';
import {
  Graph,
  IGraph,
  UnreadableRecord,
  CreateGraphRequest,
  UpdateGraphRequest,
  BranchGraphRequest,
  GraphStorage,
  MergeGraphRequest,
  MergeChange,
  MergeConflict,
  MergeAnomaly,
  MergeCounts,
  MergeMode,
  MergeResult,
  MergeWarning,
  VersionRef,
  VersionOperation,
  ManualResolution,
  findInvalidManualResolutions,
  isManualResolution,
} from '../models/Graph';
import { branchDivergence, type BranchDivergence, type DivergenceDates } from './branchDivergence';
import { GraphRepository, BranchFill, GraphListOptions, GraphListResult } from '../repositories/GraphRepository';
import { copySuggestionFeedback } from '../repositories/SuggestionFeedbackRepository';
import { ResolvedGraphData, EntityChanges, StaleVersionError } from '../repositories/VersionRepository';
import {
  AppError,
  ValidationError,
  NotFoundError,
  GraphBeingCopiedError,
  GraphNotDeletedError,
  BranchInProgressError,
  CollectionInProgressError,
  IdempotencyKeyReusedError,
  DataCorruptionError,
  UnreadableRecordsError,
  wayPastDamage,
  CalendarChangeError,
  MergeCalendarError,
} from '../utils/errors';
import { validateMergedEntity, describeMergedEntityProblems, readMergedPayload } from './mergedEntityValidation';
import { findMergeBase } from './mergeHistory';
import { describeChanges, mergeThreeWay, parentOfArc, recordKey } from './threeWayMerge';
import { stronglyConnected, successors } from './importPlan';
import { gapOf, problemsMade } from './mergeExportCheck';
import type { GraphProblem, GraphRule } from './exportable';
import { createLogger, ILogger } from '../utils/logger';
import { isTemporalInversion } from '@/utils/causalOrder';
import { checkpoint, currentBudget, isCancellation } from '@/utils/requestBudget';
import { TaskSlots } from '@/utils/taskSlots';
import { versionMatches } from '@/utils/versionSearch';
import {
  type AxisTime,
  type WorldCalendarSet,
  calendarSetFromInput,
  calendarsAgree,
  sameCalendarSet,
  storedCalendarSet,
  toAxisTime,
} from '@althistory/calendar';
import { type CalendarChangeReport, howToAnswer, planCalendarChange } from './calendarChange';
import { pressuresRedated, sentencesAsOne } from './keptPressures';
import { type DateMove, movedRecord, movesBetween } from './dateMoves';
import { withGraphRead } from '@/utils/graphReaders';
import { noteCalendarChange, whileCalendarsChange, withGraphWrite } from '@/utils/graphWriteLock';
import { shortName } from '@/utils/shortName';
import type { HeadReplacedHook } from './LiveStoreSyncService';
import type { ChangeBody } from './ChangeFeedService';

/**
 * How many times a merge is recomputed when a concurrent commit advances the
 * target between the diff and the commit. Bounded so a hot graph cannot spin
 * forever.
 */
const MAX_MERGE_ATTEMPTS = 5;

/** A preview holds two or three whole graphs in memory: more at once would starve every other request (#171). */
const PREVIEWS_AT_ONCE = 3;
/** Of one API key, so that the others still get theirs. */
const PREVIEWS_AT_ONCE_PER_KEY = 2;

/** How soon to ask again for a branch that is still being made. */
const BRANCH_RETRY_SECONDS = 5;
/** The same for a request whose collection is still running. */
const COLLECTION_RETRY_SECONDS = 5;

/**
 * Whether a record really has a key of its own.
 *
 * A plain truthiness lookup would find `Object.prototype` members, so an id of
 * "constructor" or "toString" would look like an entity that exists.
 */
function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

export interface GraphServiceConfig {
  dataDir: string;
  /**
   * Called after an operation that writes only the version tree (branch,
   * rollback, merge, commitChanges) so the graph's live store can be brought
   * up to the new head. Without it the entity routes and the UI keep showing
   * the old state. See `LiveStoreSyncService`.
   */
  onHeadReplaced?: HeadReplacedHook;
  /**
   * Called after a version that changed no entity (a new calendar): the live
   * store already holds what it names, and can note that it holds it too.
   */
  onVersionOnly?(graphId: string, version: VersionRef): Promise<void>;
  /**
   * Told when a graph is made, changed (name, description, status, calendar) or
   * deleted, for the live change feed. A failure is logged, never raised.
   */
  onGraphChanged?: (graphId: string, change: Extract<ChangeBody, { kind: 'graph' }>) => void;
  /**
   * Called before a deleted graph is restored: checks its live store against
   * its head, as a start does for every graph that is not deleted. A failure
   * leaves the graph deleted.
   */
  beforeRestore?: (graphId: string) => Promise<void>;
  /**
   * Removes what is kept of a graph that is being permanently deleted outside
   * its version store: live data, backups, finished exports. Called again for
   * a removal a stopped process did not finish, so what is gone already is no
   * error. It tries everything before it throws.
   */
  removeGraphData?: (graphId: string) => Promise<void>;
  /**
   * The rules an import checks that these contents of a graph break (see
   * `mergeExportCheck.ts`). A merge that would break one is refused; without
   * the check, only the merge's own checks are made.
   */
  exportProblems?: (graph: IGraph, data: ResolvedGraphData, everyFault?: boolean) => Promise<GraphProblem[]>;
}

/** The events a link joins, under any name an older version gave them. */
const linkEnds = (link: Record<string, unknown>): [cause: string | undefined, effect: string | undefined] => [
  (link.cause_event_id || link.causeEventId || link.causeId) as string | undefined,
  (link.effect_event_id || link.effectEventId || link.effectId) as string | undefined,
];

/** The links between two events at one moment, which alone can close a loop of causes. */
function simultaneousLinks({ events, relationships }: ResolvedGraphData): Array<{ from: string; to: string }> {
  const timeOf = (id: string): AxisTime | null =>
    hasOwn(events, id) ? toAxisTime(events[id].timestamp || events[id].time) : null;
  return Object.values(relationships).flatMap((link) => {
    const [from, to] = linkEnds(link);
    if (!from || !to || from === to) return [];
    const time = timeOf(from);
    return time !== null && time === timeOf(to) ? [{ from, to }] : [];
  });
}

/**
 * The loops of causes in `merged` that go through a link `before` does not have
 * between the two events at one moment: one for each group of events that lead
 * to each other. A link inside such a group is always on a loop.
 */
function causalCycles(merged: ResolvedGraphData, before: ResolvedGraphData): string[][] {
  const links = simultaneousLinks(merged);
  const next = successors(links);
  const component = stronglyConnected(next);
  const inLoop = links.filter(({ from, to }) => component.get(from) === component.get(to));
  if (inLoop.length === 0) return [];
  const edge = ({ from, to }: { from: string; to: string }): string => JSON.stringify([from, to]);
  const had = new Set(simultaneousLinks(before).map(edge));
  const said = new Set<number>();
  return inLoop.flatMap((link) => {
    const group = component.get(link.from)!;
    if (said.has(group) || had.has(edge(link))) return [];
    said.add(group);
    // The shortest way back from the effect to the cause.
    const cameFrom = new Map<string, string>([[link.to, link.from]]);
    for (const id of cameFrom.keys()) {
      if (id === link.from) break;
      for (const effect of next.get(id) ?? []) if (!cameFrom.has(effect)) cameFrom.set(effect, id);
    }
    const back = [link.from];
    for (let id = cameFrom.get(link.from)!; id !== link.from; id = cameFrom.get(id)!) back.unshift(id);
    return [[link.from, ...back]];
  });
}

/** The graph a branch was made from, when it is deleted. */
export interface DeletedParent {
  id: string;
  /** Left out when it is gone for good, or the key may not read it. */
  name?: string;
  /** False when it was permanently deleted. */
  restorable: boolean;
}

/** The merge's own anomalies that say the same as a broken rule. */
const SAID_BY_THE_MERGE: Partial<Record<GraphRule, ReadonlyArray<MergeAnomaly['type']>>> = {
  causal_order: ['temporal_inversion'],
  causal_cycle: ['causal_cycle', 'temporal_inversion'],
  link_self: ['causal_cycle'],
  link_event_missing: ['orphan_relationship'],
  arc_parent_missing: ['orphan_reference'],
  pressure_reference: ['orphan_reference'],
  arc_parent_cycle: ['arc_cycle'],
  // No level fits an arc that is its own ancestor.
  arc_level: ['arc_cycle'],
};

/** A merge worked out and not written (see `GraphService.planMerge`). */
interface MergePlan {
  targetVersion: number | null;
  sourceVersion: number | null;
  /** The target as it is, and as the merge leaves it. */
  before: ResolvedGraphData;
  merged: ResolvedGraphData;
  changes: EntityChanges;
  conflicts: MergeConflict[];
  anomalies: MergeAnomaly[];
  warnings: MergeWarning[];
  mode: MergeMode;
  base: Array<{ graphId: string; version: number }> | null;
  upToDate: boolean;
}

const isEmpty = (changes: EntityChanges): boolean =>
  changes.added.length + changes.modified.length + changes.deleted.length === 0;

/** An entry of a map a request sent, by its own keys only. */
function ownValue<T>(map: Record<string, T> | undefined, key: string): T | undefined {
  return map && hasOwn(map, key) ? map[key] : undefined;
}

function countChanges(changes: EntityChanges): Record<MergeChange['change'], MergeCounts> {
  const count = (list: ReadonlyArray<{ type: keyof MergeCounts }>): MergeCounts => {
    const counts: MergeCounts = { event: 0, arc: 0, relationship: 0, pressure: 0 };
    for (const { type } of list) counts[type] += 1;
    return counts;
  };
  return { added: count(changes.added), modified: count(changes.modified), deleted: count(changes.deleted) };
}

/** A blended payload read and checked against the two records it blends. */
function readBlend(
  key: string,
  payload: Record<string, unknown>,
  conflict: MergeConflict | undefined,
  calendar: WorldCalendarSet | undefined
): { value: Record<string, unknown>; problems: string[] } {
  if (!conflict) {
    return { value: payload, problems: [`${key} is not in conflict, so there is nothing to combine; choose a side`] };
  }
  const { entityType, entityId, targetVersion, sourceVersion } = conflict;
  if (!targetVersion || !sourceVersion) {
    return {
      value: payload,
      problems: [`${key} was deleted on one side, so its fields cannot be combined; choose a side`],
    };
  }
  const kinds = validateMergedEntity(entityType, targetVersion, payload, sourceVersion);
  if (kinds.length > 0) {
    return { value: payload, problems: [describeMergedEntityProblems(entityType, entityId, kinds)] };
  }
  const read = readMergedPayload(entityType, targetVersion, sourceVersion, payload, calendar);
  return {
    value: read.value,
    problems: read.problems.length > 0 ? [describeMergedEntityProblems(entityType, entityId, read.problems)] : [],
  };
}

/**
 * The links of `base` a graph deleted before it deleted an event they joined.
 * The two versions alone cannot tell them from the links the event took with
 * it, which come back if the merge keeps the event. `line` is the graph's
 * versions, newest first, and those of what it was branched from: the link may
 * have been deleted before the branch was made.
 */
function linksDeletedAlone(
  line: readonly VersionRef[],
  base: ResolvedGraphData,
  now: ResolvedGraphData
): ReadonlySet<string> {
  const left = new Map<string, string[]>();
  for (const [id, link] of Object.entries(base.relationships)) {
    if (hasOwn(now.relationships, id)) continue;
    const ends = [String(link.cause_event_id), String(link.effect_event_id)];
    if (ends.some((event) => hasOwn(base.events, event) && !hasOwn(now.events, event))) left.set(id, ends);
  }
  const alone = new Set<string>();
  for (const { changes } of line) {
    if (left.size === 0) break;
    const events = new Set(changes.deleted.filter(({ type }) => type === 'event').map(({ id }) => id));
    for (const { type, id } of changes.deleted) {
      const ends = type === 'relationship' ? left.get(id) : undefined;
      if (!ends) continue;
      if (!ends.some((event) => events.has(event))) alone.add(id);
      left.delete(id);
    }
  }
  return alone;
}

/** A graph's name as a person types it: a screen shows two spaces as one, and says nothing of how an accent is composed. */
const typedName = (name: string): string => name.normalize('NFC').replace(/\s+/g, ' ').trim();

function twoWayWarning(reason: 'unrelated' | 'unreadable', target: string, source: string): MergeWarning {
  const why =
    reason === 'unrelated'
      ? `“${source}” and “${target}” have no version in common`
      : `The version “${source}” and “${target}” had in common cannot be read`;
  return {
    code: 'UNRELATED_HISTORIES',
    message:
      `${why}, so the merge cannot tell what each side changed. Everything that is only in “${source}” is added, ` +
      `even if it was once deleted from “${target}”; every record that differs needs a choice; nothing is deleted.`,
  };
}

/** A version two graphs share, with its dates where both have since moved them: a record only one of them edited is no conflict. */
function withDatesMoved(base: ResolvedGraphData, moves: readonly DateMove[]): ResolvedGraphData {
  const all = (type: 'event' | 'arc', records: ResolvedGraphData['events']): ResolvedGraphData['events'] =>
    Object.fromEntries(
      Object.entries(records).map(([id, record]) => {
        const moved = movedRecord(type, id, record, moves);
        return [id, moved.ok ? moved.data : record];
      })
    );
  return { ...base, events: all('event', base.events), arcs: all('arc', base.arcs) };
}

/** Why a merge is refused after a calendar moved the dates of one side, and what makes it possible. */
function calendarsRefusal(
  target: IGraph,
  source: IGraph,
  moved: ReadonlyArray<'target' | 'source'>
): MergeCalendarError {
  // The side that kept its dates where they were can follow the other.
  const [keeps, follows] = moved.includes('target') ? [target, source] : [source, target];
  const [first, second] = [shortName(keeps.name), shortName(follows.name)];
  const same = keeps.calendar
    ? `Give “${second}” the calendar of “${first}”, keeping its dates as they are written, and merge again.`
    : `Remove the calendar of “${second}”, and merge again.`;
  return new MergeCalendarError(
    `The dates of ${moved.length > 1 ? `“${first}” and “${second}” have both` : `“${first}” have`} moved on the timeline with a new ` +
      `calendar since the two graphs were the same, and “${second}” has another. Merged, the same moment would be a ` +
      `different date in each. Nothing was merged. ${same}`,
    {
      moved: [...moved],
      calendarFrom: keeps.id,
      giveCalendarTo: follows.id,
      keepDates: keeps.calendar ? 'written' : 'moments',
    }
  );
}

function calendarWarning(target: IGraph, source: IGraph): MergeWarning {
  return {
    code: 'CALENDAR_MISMATCH',
    message: target.calendar
      ? `“${source.name}” ${source.calendar ? 'counts its dates in other world calendars' : 'has no world calendar'}. ` +
        `The merge does not change the calendar of “${target.name}”: merged dates keep their moment and are shown in it.`
      : `“${source.name}” has world calendars and “${target.name}” has none. The merge does not bring them: merged dates ` +
        'keep their moment and are shown as Gregorian dates. Give the graph the calendar first to keep them.',
  };
}

/**
 * Simple in-memory rate limiter for expensive operations
 */
/**
 * A calendar from a request, as the set to store: a set, or the earlier form
 * (a relabelled Gregorian calendar) converted; a ValidationError naming what
 * is wrong with it otherwise.
 */
function checkedCalendar(value: unknown): WorldCalendarSet {
  try {
    return calendarSetFromInput(value);
  } catch (err) {
    throw new ValidationError((err as Error).message, 'calendar', value);
  }
}

/** What a request says of a calendar change besides the calendar, checked by type. */
function checkCalendarOptions({ calendar, keepDates, confirmDateChanges }: UpdateGraphRequest): void {
  if (keepDates !== undefined && keepDates !== 'moments' && keepDates !== 'written') {
    throw new ValidationError('keepDates must be "moments" or "written"', 'keepDates', keepDates);
  }
  if (confirmDateChanges !== undefined && typeof confirmDateChanges !== 'boolean') {
    throw new ValidationError('confirmDateChanges must be true or false', 'confirmDateChanges', confirmDateChanges);
  }
  if (calendar === undefined && (keepDates !== undefined || confirmDateChanges !== undefined)) {
    throw new ValidationError('keepDates and confirmDateChanges are about a new calendar: give `calendar`', 'calendar');
  }
}

/**
 * Run a graph write, answering the model's own validation failure ("Graph
 * validation failed: ...", a plain Error) as the 400 it is rather than a 500
 * (#86): a name over 255 characters, say.
 */
async function asValidationError<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (
      error instanceof Error &&
      !(error instanceof ValidationError) &&
      error.message.includes('Graph validation failed')
    ) {
      throw new ValidationError(error.message.slice(error.message.indexOf('Graph validation failed')));
    }
    throw error;
  }
}

/**
 * Service for managing graphs with business logic.
 *
 * ## Cross-graph references
 *
 * An event or an arc that points into another graph records it in its own
 * `metadata.crossGraphRefs` array -- that is the one representation for those
 * entities. `ImportService` writes it when it reads `data.crossGraphRefs`,
 * and `ExportService` hoists it back into `data.crossGraphRefs` on the way out
 * (round-trip covered by `ImportService.test.ts` and `ExportService.test.ts`).
 *
 * A causal relationship that reaches into another graph is recorded
 * differently: the relationship itself carries `causeGraphId`/
 * `effectGraphId`. That is a property of the link, not a reference hanging off
 * an entity, and it is validated separately (graph existence).
 *
 * A second, parallel registry used to live here -- `cross-references.json`,
 * `registerCrossGraphReference`, `getReferencesFromGraph`/`ToGraph`, a
 * per-commit scan and a `ReferenceNotification` queue. Nothing wrote it, so it
 * was always empty, and the scans and notifications it drove could never fire.
 * It was removed rather than wired up: the entity metadata is what import and
 * export actually use, and a notification system is a feature, not a cleanup.
 */
export class GraphService {
  private readonly graphRepository: GraphRepository;
  private readonly dataDir: string;
  private readonly onHeadReplaced?: HeadReplacedHook;
  private readonly onVersionOnly?: GraphServiceConfig['onVersionOnly'];
  private readonly onGraphChanged?: GraphServiceConfig['onGraphChanged'];
  private readonly exportProblems?: GraphServiceConfig['exportProblems'];
  private readonly beforeRestore?: GraphServiceConfig['beforeRestore'];
  private readonly removeGraphData?: GraphServiceConfig['removeGraphData'];
  /** The graphs a call is removing for good now. */
  private readonly removing = new Set<string>();
  private readonly logger: ILogger;
  private readonly previews = new TaskSlots(PREVIEWS_AT_ONCE, PREVIEWS_AT_ONCE_PER_KEY);

  constructor(config: GraphServiceConfig) {
    this.graphRepository = new GraphRepository({ dataDir: config.dataDir });
    this.dataDir = config.dataDir;
    this.onHeadReplaced = config.onHeadReplaced;
    this.onVersionOnly = config.onVersionOnly;
    this.onGraphChanged = config.onGraphChanged;
    this.exportProblems = config.exportProblems;
    this.beforeRestore = config.beforeRestore;
    this.removeGraphData = config.removeGraphData;
    // Allow 10 expensive operations per minute
    this.logger = createLogger('GraphService');
  }

  /**
   * Initialize the service
   */
  async initialize(): Promise<void> {
    await this.graphRepository.initialize();
  }

  /**
   * Create a new graph
   */
  async createGraph(
    request: CreateGraphRequest,
    /** `copying`: the graph a copy will fill; announced by `finishCopy` once it is complete (#47). */
    options: { copying?: boolean } = {}
  ): Promise<IGraph> {
    // Validate request: by type first, so a number is a 400 and not a crash in trim() (#86).
    const name: unknown = request.name;
    if (typeof name !== 'string' || name.trim().length === 0) {
      throw new ValidationError(
        name === undefined || name === '' ? 'Graph name is required' : 'Graph name must be a non-empty string',
        'name',
        name
      );
    }
    const description: unknown = request.description;
    if (description !== undefined && description !== null && typeof description !== 'string') {
      throw new ValidationError('Graph description must be a string', 'description', description);
    }

    const graph = await asValidationError(() =>
      this.graphRepository.create({
        name: request.name.trim(),
        description: request.description?.trim(),
        calendar: request.calendar === undefined ? undefined : checkedCalendar(request.calendar),
        ...(options.copying ? { status: 'copying' as const } : {}),
      })
    );

    if (options.copying) return graph.toJSON();
    this.announce(graph.id, {
      kind: 'graph',
      operation: 'create',
      name: graph.name,
      summary: `Created the graph “${graph.name}”`,
    });
    return graph.toJSON();
  }

  /** Tell the live change feed about a graph-level change. Never throws. */
  private announce(graphId: string, change: Extract<ChangeBody, { kind: 'graph' }>): void {
    try {
      this.onGraphChanged?.(graphId, change);
    } catch (error) {
      this.logger.warn('Could not announce a graph change', {
        graphId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * A graph to read or change: missing or deleted is a 404, and a copy still filling is
   * a 409, since it is incomplete until the copy ends (#47).
   */
  private async usableGraph(
    id: string,
    notFound = 'Graph not found'
  ): Promise<NonNullable<Awaited<ReturnType<GraphRepository['findById']>>>> {
    assertSafeGraphId(id);
    const graph = await this.graphRepository.findById(id);
    // A deleted graph is not found, as `X-Graph-Id` answers.
    if (!graph || graph.status === 'deleted') {
      throw new NotFoundError(notFound, 'Graph', id);
    }
    if (graph.status === 'copying') {
      throw new GraphBeingCopiedError(id);
    }
    return graph;
  }

  /**
   * Refuse a graph that cannot be read or written as an open one: one that
   * does not exist or was deleted is not found, as `X-Graph-Id` answers, and
   * one still being copied is refused. What opens a live store by a graph's id
   * asks first (`Container.existingGraphRepositories`): the store is made on
   * first use, so a mistyped id read from, and wrote to, a graph nobody could
   * see.
   */
  async requireGraph(id: string): Promise<void> {
    try {
      assertSafeGraphId(id);
    } catch (error) {
      if (error instanceof ValidationError) throw new NotFoundError('Graph not found', 'Graph', id);
      throw error;
    }
    await this.usableGraph(id);
  }

  /**
   * A copy has filled its graph: it becomes an ordinary graph, listed and
   * opened like any other, and is announced to the graph list now rather
   * than when it was made. False when the graph is no longer a copy filling.
   */
  async finishCopy(id: string, summary?: string): Promise<boolean> {
    const updated = await this.graphRepository.update(id, { status: 'active' }, (graph) => graph.status === 'copying');
    if (!updated) return false;
    this.announce(id, {
      kind: 'graph',
      operation: 'create',
      name: updated.name,
      summary: summary ?? `Created the graph “${updated.name}”`,
    });
    return true;
  }

  /**
   * Get a graph by ID
   */
  async getGraph(id: string): Promise<IGraph> {
    return (await this.usableGraph(id)).toJSON();
  }

  /** Whether the graph a branch was made from is deleted, and can be restored; null when it is there. */
  async deletedParentOf(graph: Pick<IGraph, 'parentGraphId'>): Promise<DeletedParent | null> {
    const id = graph.parentGraphId;
    if (!id) return null;
    const parent = await this.graphRepository.findById(id);
    if (parent) return parent.status === 'deleted' ? { id, name: parent.name, restorable: true } : null;
    // Listed but not readable is damaged, not deleted; one whose removal was begun is gone.
    return (await this.graphRepository.exists(id)) ? null : { id, restorable: false };
  }

  /**
   * List the graphs, without the deleted ones unless they are asked for
   * (`status: 'deleted'`).
   */
  async listGraphs(options?: GraphListOptions): Promise<GraphListResult> {
    return this.graphRepository.findAll(options);
  }

  /**
   * Update a graph
   */
  async updateGraph(id: string, request: UpdateGraphRequest): Promise<IGraph> {
    // A client's mistake is a 400, not the model's plain Error answered 500
    // (#86); and `deleted` is DELETE's to set, which also moves the active
    // graph and announces the deletion.
    const status: unknown = request.status;
    if (status !== undefined && status !== 'active' && status !== 'archived') {
      throw new ValidationError(
        status === 'deleted'
          ? 'Status must be active or archived; delete a graph with DELETE /api/graphs/:id'
          : 'Status must be active or archived',
        'status',
        status
      );
    }
    const name: unknown = request.name;
    if (name !== undefined && (typeof name !== 'string' || name.trim().length === 0)) {
      throw new ValidationError('Graph name must be a non-empty string', 'name', name);
    }
    const description: unknown = request.description;
    if (description !== undefined && typeof description !== 'string') {
      throw new ValidationError('Graph description must be a string', 'description', description);
    }
    checkCalendarOptions(request);
    try {
      await this.usableGraph(id);
    } catch (error) {
      // Setting the status used to undelete a graph; a restore does more, and has its own route.
      const restorable = status === 'active' && error instanceof NotFoundError;
      if (restorable && (await this.graphRepository.findById(id))?.status === 'deleted') {
        throw new NotFoundError(
          'Graph not found: it was deleted. Restore it with POST /api/graphs/:id/restore',
          'Graph',
          id
        );
      }
      throw error;
    }
    const calendar =
      request.calendar === undefined || request.calendar === null
        ? request.calendar
        : checkedCalendar(request.calendar);
    const update = (rest: { calendar?: WorldCalendarSet | null } = {}) =>
      asValidationError(() =>
        this.graphRepository.update(
          id,
          { name: request.name?.trim(), description: request.description?.trim(), status: request.status, ...rest },
          // Deleted since it was looked at: the change must not bring it back.
          (now) => now.status !== 'deleted' && now.status !== 'copying'
        )
      );
    let graph: Graph | null;
    if (calendar === undefined) graph = await update();
    else {
      // The rest of the request is checked before the calendar's version is recorded.
      const problems = Graph.validate({ name: request.name ?? 'unchanged', description: request.description }).errors;
      if (problems.length > 0) throw new ValidationError(`Graph validation failed: ${problems.join(', ')}`);
      // The only write on the graph from the dates it reads to the live store
      // it leaves: no edit is judged against, or undone by, half of a change.
      graph = await withGraphWrite(id, async () => {
        const recorded = await this.changeCalendar(id, calendar, request);
        // The version's own write set the calendar; setting it once more could undo a later one.
        return update(recorded ? {} : { calendar });
      });
    }

    if (!graph) {
      throw new NotFoundError('Graph not found', 'Graph', id);
    }

    const fields = [
      ...(request.name !== undefined ? ['name'] : []),
      ...(request.description !== undefined ? ['description'] : []),
      ...(request.status !== undefined ? ['status'] : []),
      ...(request.calendar !== undefined ? ['calendar'] : []),
    ];
    this.announce(id, {
      kind: 'graph',
      operation: 'update',
      fields,
      name: graph.name,
      summary:
        fields.length === 1 && fields[0] === 'calendar'
          ? `Changed the calendar of “${graph.name}”`
          : `Changed the graph “${graph.name}”`,
    });
    return graph.toJSON();
  }

  /**
   * What `updateGraph` with this calendar would do to the graph's dates; nothing is changed.
   */
  async previewCalendarChange(id: string, request: UpdateGraphRequest): Promise<CalendarChangeReport> {
    checkCalendarOptions(request);
    if (request.calendar === undefined) {
      throw new ValidationError('A dry run shows what a new calendar does: give `calendar`', 'dryRun', true);
    }
    const graph = await this.usableGraph(id);
    const calendar = request.calendar === null ? null : checkedCalendar(request.calendar);
    const { events, arcs, relationships } = await this.graphRepository.checkout(id);
    return planCalendarChange({ events, arcs, relationships }, graph.calendar ?? null, calendar, id).report;
  }

  /**
   * Change the calendars of a graph that has dates, as one version, so that
   * restoring the version before brings back the calendars and the moments
   * alike. Refused (409) when dates would read differently and that was not
   * confirmed, or when dates to be kept as written cannot be (see
   * `services/calendarChange.ts`). Whether a version was recorded, and the
   * calendar set with it: a graph without a history has nothing to record.
   */
  private async changeCalendar(
    id: string,
    after: WorldCalendarSet | null,
    request: UpdateGraphRequest
  ): Promise<boolean> {
    for (let attempt = 1; ; attempt++) {
      const before = (await this.usableGraph(id)).calendar ?? null;
      if (sameCalendarSet(before, after)) return false;
      const latest = await this.graphRepository.getLatestVersion(id);
      if (!latest) {
        if (!calendarsAgree(before, after)) noteCalendarChange(id);
        return false;
      }
      // Moving some of the dates and not one that could not be read would break their order unseen.
      const written = request.keepDates === 'written';
      const data = await this.graphRepository.checkout(id, latest.version, { strict: written });
      const { report, moves } = planCalendarChange(data, before, after, id);

      if (written && !report.writtenDates.possible) {
        const { problems, problemCount } = report.writtenDates;
        throw new CalendarChangeError(
          'CALENDAR_DATES_NOT_KEPT',
          `The new calendar cannot keep the dates as they are written: ${problems[0]!.message}` +
            `${problemCount > 1 ? ` (and ${problemCount - 1} more)` : ''}. Nothing was changed.`,
          report
        );
      }
      if (!written && report.changed > 0 && request.confirmDateChanges !== true) {
        const [first] = report.examples;
        throw new CalendarChangeError(
          'CALENDAR_CHANGES_DATES',
          `The new calendar would write ${report.changed} of the graph's ${report.dates} dates differently ` +
            `(“${shortName(first!.name)}”: ${first!.before} would read ${first!.after}). Nothing was changed. ` +
            howToAnswer(report, 'Send confirmDateChanges: true', 'keepDates: "written"'),
          report
        );
      }

      const movedEvents = new Map(
        written ? moves.filter((move) => move.type === 'event').map((e) => [e.id, e.data]) : []
      );
      const resaid = pressuresRedated(data, movedEvents, before, after);

      // Out of time while it was worked out: nothing has been written.
      checkpoint();
      const name = after?.calendars.find((definition) => definition.id === after.primary)?.name;
      const description =
        (after ? `Changed the calendar to “${name}”` : 'Removed the calendar') +
        (written && moves.length > 0 ? ', keeping the dates as written' : '');
      try {
        await whileCalendarsChange(id, async () => {
          const version = await this.graphRepository.commitChanges(
            id,
            { added: [], modified: [...(written ? moves : []), ...resaid], deleted: [] },
            'update',
            description,
            undefined,
            undefined,
            latest.version,
            { calendarChange: { before, after } }
          );
          try {
            if (written && moves.length > 0) await this.onHeadReplaced?.(id, 'sync');
            else await this.onVersionOnly?.(id, version);
          } finally {
            // Last: until the live store is rebuilt, a date read from it may be one of either calendar.
            // Other names for the same dates change nothing that was read.
            if (!calendarsAgree(before, after)) noteCalendarChange(id);
          }
        });
      } catch (error) {
        // Another write came first: what it left is judged afresh.
        if (error instanceof StaleVersionError && attempt < MAX_MERGE_ATTEMPTS) continue;
        throw error;
      }
      return true;
    }
  }

  /**
   * Delete a graph. It keeps its data and can be restored (`restoreGraph`);
   * until then it is not found by anything but the list of deleted graphs.
   *
   * Deleting, restoring and removing for good are writes: each has the graph
   * to itself (`withGraphWrite`) and reads its status in its turn, so of two
   * at once the second finds what the first did.
   */
  async deleteGraph(id: string): Promise<void> {
    // An id is a directory name; "../x" is refused before it is looked for.
    assertSafeGraphId(id);
    return withGraphWrite(id, () => this.deleteGraphNow(id));
  }

  private async deleteGraphNow(id: string): Promise<void> {
    // Its name, for the announcement; a graph that cannot be read is still deleted.
    let before: { name: string; status: string } | null | undefined;
    try {
      before = await this.graphRepository.findById(id);
    } catch {
      before = null;
    }
    // A copy still filling is stopped by cancelling it, which removes it (#47).
    if (before?.status === 'copying') {
      throw new GraphBeingCopiedError(id);
    }
    if (before?.status === 'deleted') {
      throw new NotFoundError('Graph not found', 'Graph', id);
    }
    const success = await this.graphRepository.delete(id);
    if (!success) {
      throw new NotFoundError('Graph not found', 'Graph', id);
    }
    this.announce(id, {
      kind: 'graph',
      operation: 'delete',
      ...(before ? { name: before.name } : {}),
      summary: before ? `Deleted the graph “${before.name}”` : 'Deleted a graph',
    });
  }

  /** The deleted graph `id` names: 404 when there is no such graph, 409 when it is not deleted. */
  private async requireDeleted(id: string, asked: 'restored' | 'permanently deleted'): Promise<Graph> {
    assertSafeGraphId(id);
    const graph = await this.graphRepository.findById(id);
    if (!graph) throw new NotFoundError('Graph not found', 'Graph', id);
    if (graph.status === 'copying') throw new GraphBeingCopiedError(id);
    if (graph.status !== 'deleted') throw new GraphNotDeletedError(id, asked);
    return graph;
  }

  /**
   * Bring a deleted graph back as it was: its events, arcs, links and
   * versions, its id (so its branches and the keys limited to it find it
   * again) and the status it had.
   */
  async restoreGraph(id: string): Promise<IGraph> {
    assertSafeGraphId(id);
    return withGraphWrite(id, () => this.restoreGraphNow(id));
  }

  private async restoreGraphNow(id: string): Promise<IGraph> {
    await this.requireDeleted(id, 'restored');
    await this.beforeRestore?.(id);
    const graph = await this.graphRepository.restore(id);
    if (!graph) throw new NotFoundError('Graph not found', 'Graph', id);
    this.announce(id, {
      kind: 'graph',
      operation: 'update',
      // `deleted` only here: what tells a restore from any other change of status.
      fields: ['status', 'deleted'],
      name: graph.name,
      summary: `Restored the graph “${graph.name}”`,
    });
    return graph.toJSON();
  }

  /**
   * Remove a deleted graph and everything it holds for good. Only a graph
   * deleted before can be, and only by a caller who gives its `name`, so that
   * a wrong id removes nothing. Refused (`GraphInUseError`) while a copy, an
   * export, a branch, a merge or a read of the whole graph is under way, which
   * would end with part of it.
   *
   * `complete: false` when the graph is gone but some of its files could not
   * be removed: the same call again tries them, and so does the next start
   * (`finishRemovals`).
   */
  async deleteGraphPermanently(id: string, name: unknown): Promise<{ complete: boolean }> {
    assertSafeGraphId(id);
    const checkName = (of: string): void => {
      if (typeof name === 'string' && typedName(name) === typedName(of)) return;
      throw new ValidationError('name must be the name of the graph, exactly as it is written', 'name', name);
    };
    // Asked again for one whose files would not all go the last time.
    const left = this.removing.has(id)
      ? undefined
      : (await this.graphRepository.unfinishedRemovals()).find((each) => each.id === id);
    if (left && !this.removing.has(id)) {
      if (left.name !== undefined) checkName(left.name);
      return { complete: await this.finishRemoval(id) };
    }
    return withGraphWrite(id, async () => {
      const graph = await this.requireDeleted(id, 'permanently deleted');
      checkName(graph.name);
      this.removing.add(id);
      try {
        if (!(await this.graphRepository.beginRemoval(id))) throw new NotFoundError('Graph not found', 'Graph', id);
        const complete = await this.finishRemoval(id);
        this.announceRemoved(id, graph.name);
        return { complete };
      } finally {
        this.removing.delete(id);
      }
    });
  }

  /** Remove what is left of a graph whose removal was begun; false when some of it would not go. */
  private async finishRemoval(id: string): Promise<boolean> {
    try {
      await this.removeGraphData?.(id);
      await this.graphRepository.finishRemoval(id);
      return true;
    } catch (error) {
      this.logger.error(
        'Could not remove everything of a permanently deleted graph; the next start tries again',
        error,
        {
          graphId: id,
        }
      );
      return false;
    }
  }

  /** Finish the removals a stopped process began. Run at start; the ids of the graphs that are now gone. */
  async finishRemovals(): Promise<string[]> {
    const done: string[] = [];
    for (const { id, name } of await this.graphRepository.unfinishedRemovals()) {
      this.logger.warn('Finishing the removal of a permanently deleted graph', { graphId: id, name });
      if (await this.finishRemoval(id)) done.push(id);
    }
    return done;
  }

  /**
   * Remove a graph for good that nobody could open yet (a copy that failed),
   * and tell the graph list it is gone. A graph that is not there already is
   * no error.
   */
  async removeGraph(id: string): Promise<void> {
    let before: { name: string } | null = null;
    try {
      before = await this.graphRepository.findById(id);
    } catch {
      before = null;
    }
    if (!(await this.graphRepository.hardDelete(id))) return;
    this.announceRemoved(id, before?.name);
  }

  private announceRemoved(id: string, name: string | undefined): void {
    this.announce(id, {
      kind: 'graph',
      operation: 'delete',
      ...(name !== undefined ? { name } : {}),
      summary: name !== undefined ? `Removed the graph “${name}”` : 'Removed a graph',
    });
  }

  /**
   * Get the active graph
   */
  async getActiveGraph(): Promise<IGraph | null> {
    const graph = await this.graphRepository.getActiveGraph();
    return graph?.toJSON() || null;
  }

  /**
   * Set the active graph
   */
  async setActiveGraph(id: string): Promise<void> {
    const graph = await this.usableGraph(id);
    const success = await this.graphRepository.setActiveGraph(id);
    if (!success) {
      throw new ValidationError(
        graph.status === 'archived'
          ? `“${graph.name}” is archived. Change its status to active to open it`
          : 'Cannot activate graph - not found or not active status',
        'id'
      );
    }
  }

  /**
   * Get version history for a graph
   */
  async getVersionHistory(
    graphId: string,
    limit = 50,
    offset = 0,
    query = ''
  ): Promise<{ versions: VersionRef[]; total: number }> {
    await this.usableGraph(graphId);

    if (!query.trim()) return this.graphRepository.getVersionHistory(graphId, limit, offset);
    // Of the whole history: `total`, `limit` and `offset` are of the versions that match.
    const { versions } = await this.graphRepository.getVersionHistory(graphId, Number.MAX_SAFE_INTEGER, 0);
    const matching = versions.filter((version) => versionMatches(version, query));
    return { versions: matching.slice(offset, offset + limit), total: matching.length };
  }

  /**
   * Name a version, so a writer can find it again ("Before the strike"), or
   * clear its name with an empty label. At most 80 characters.
   */
  async setVersionLabel(graphId: string, version: number, label: string): Promise<VersionRef> {
    await this.usableGraph(graphId);
    const target = await this.graphRepository.getVersion(graphId, version);
    if (!target) {
      throw new NotFoundError('Version not found', 'Version', version.toString());
    }
    const trimmed = label.trim();
    if (trimmed.length > 80) {
      throw new ValidationError('A version name is at most 80 characters', 'label', label);
    }
    await this.graphRepository.setVersionLabel(graphId, version, trimmed || null);
    return trimmed ? { ...target, label: trimmed } : target;
  }

  /**
   * Rollback a graph to a specific version
   */
  async rollbackGraph(graphId: string, version: number, userId?: string): Promise<VersionRef> {
    return withGraphWrite(graphId, () => this.rollbackGraphNow(graphId, version, userId));
  }

  private async rollbackGraphNow(graphId: string, version: number, userId?: string): Promise<VersionRef> {
    await this.usableGraph(graphId);

    // Verify the target version exists
    const targetVersion = await this.graphRepository.getVersion(graphId, version);
    if (!targetVersion) {
      throw new NotFoundError('Version not found', 'Version', version.toString());
    }

    const restore = async (): Promise<VersionRef> => {
      const made = await this.graphRepository.rollback(graphId, version, userId).catch((error: unknown) => {
        if (!(error instanceof UnreadableRecordsError)) throw error;
        throw new DataCorruptionError(
          `Version ${version} was not restored. ${error.message} Nothing was changed.`,
          undefined,
          undefined,
          undefined,
          undefined,
          error
        );
      });
      try {
        await this.onHeadReplaced?.(graphId, 'rollback');
      } finally {
        const { calendarChange } = made;
        if (calendarChange && !calendarsAgree(calendarChange.before, calendarChange.after)) noteCalendarChange(graphId);
      }
      return made;
    };
    const sameCalendars = sameCalendarSet(
      await this.graphRepository.calendarAt(graphId, version),
      (await this.usableGraph(graphId)).calendar
    );
    const versionRef = await (sameCalendars ? restore() : whileCalendarsChange(graphId, restore));
    if (versionRef.calendarChange) {
      const name = (await this.graphRepository.findById(graphId))?.name ?? graphId;
      this.announce(graphId, {
        kind: 'graph',
        operation: 'update',
        fields: ['calendar'],
        name,
        summary: `Changed the calendar of “${name}”`,
      });
    }
    return versionRef;
  }

  /** The branches being made for a request that can be sent again, by their id. */
  private readonly branching = new Map<string, Promise<IGraph>>();
  /** How long a request waits for an earlier one that is making the same branch. */
  private readonly branchWaitMs: number = 60_000;
  /** How long a request waits for the collection it asked for. */
  private readonly collectionWaitMs: number = 60_000;
  /** Branches that are listed, but whose live store was not built: a retry builds it. */
  private readonly unbuiltBranches = new Set<string>();

  /**
   * Branch a graph for a request that may be sent again (#171): the same
   * `key` from the same caller makes one branch, however often it is sent. A
   * client that got no answer can so ask again without making a second one.
   *
   * The branch's id is worked out from the key, so the answer survives a
   * restart. A retry that comes while the first try is running waits for it.
   */
  async branchGraphOnce(sourceGraphId: string, request: BranchGraphRequest, key: string, caller = ''): Promise<IGraph> {
    const digest = createHash('sha256')
      .update(JSON.stringify([caller, sourceGraphId, key]))
      .digest('hex');
    const id = `graph_${digest.slice(0, 32)}`;
    for (let running = this.branching.get(id); running; running = this.branching.get(id)) {
      // However that try ended, what is there now says what is left to do.
      await this.ended(running, this.branchWaitMs, () => new BranchInProgressError(BRANCH_RETRY_SECONDS));
      checkpoint();
    }
    const run = this.branchAs(id, sourceGraphId, request);
    this.branching.set(id, run);
    try {
      return await run;
    } finally {
      if (this.branching.get(id) === run) this.branching.delete(id);
    }
  }

  /**
   * Wait until `running`, which goes on whatever becomes of this request, has
   * ended, well or not. The request's time budget stands still meanwhile: a 408
   * ("nothing was changed") while the work goes on would be false. Past
   * `waitMs` it throws `still`, which says that it does.
   */
  private async ended(running: Promise<unknown>, waitMs: number, still: () => Error): Promise<void> {
    const budget = currentBudget();
    budget?.pause();
    let timer: NodeJS.Timeout | undefined;
    let leave: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        running.then(
          () => resolve(),
          () => resolve()
        );
        timer = setTimeout(() => reject(still()), waitMs);
        leave = () => reject(budget?.abandoned.reason);
        if (budget?.abandoned.aborted) leave();
        else budget?.abandoned.addEventListener('abort', leave, { once: true });
      });
    } finally {
      clearTimeout(timer);
      if (leave) budget?.abandoned.removeEventListener('abort', leave);
      budget?.resume();
    }
  }

  private async branchAs(id: string, sourceGraphId: string, request: BranchGraphRequest): Promise<IGraph> {
    const made = (await this.graphRepository.exists(id)) ? await this.graphRepository.findById(id) : null;
    // One made again under the id of a graph that is being removed would lose its data to that removal.
    const removed = !made && (await this.graphRepository.wasRemoved(id));
    if (!made && !removed) return this.branchGraph(sourceGraphId, request, id);
    if (!made || made.status === 'deleted') {
      throw new IdempotencyKeyReusedError(
        'The branch this Idempotency-Key made has been deleted since; send a new key',
        { id, name: made?.name ?? String(request.name), deleted: true }
      );
    }
    const name: unknown = request.name;
    const version: unknown = request.version;
    const description: unknown = request.description;
    if (
      (typeof name === 'string' ? name.trim() : name) !== made.name ||
      (typeof description === 'string' ? description.trim() : (description ?? '')) !== (made.description ?? '') ||
      (version !== undefined && version !== made.branchPoint)
    ) {
      throw new IdempotencyKeyReusedError(
        'This Idempotency-Key was sent with another branch, or its branch has been renamed since; send a new key',
        { id, name: made.name, deleted: false }
      );
    }
    if (this.unbuiltBranches.has(id)) await this.buildBranch(id);
    return made.toJSON();
  }

  /** Build a branch's live store; one that could not be is built when its request is sent again. */
  private async buildBranch(id: string): Promise<void> {
    this.unbuiltBranches.add(id);
    await this.onHeadReplaced?.(id, 'branch');
    this.unbuiltBranches.delete(id);
  }

  /**
   * Branch a graph, from its newest version or from `request.version`. The
   * branch gets a new id unless one is given. With `fill` it stays hidden and
   * unannounced: the caller works on it, then shows it with `finishCopy`, or
   * removes it (`discardCopy`) when it gives up or this throws.
   */
  async branchGraph(
    sourceGraphId: string,
    request: BranchGraphRequest,
    id?: string,
    fill?: BranchFill
  ): Promise<IGraph> {
    // Validate request, by type first (a number is a 400, not a crash in trim()).
    const name: unknown = request.name;
    if (typeof name !== 'string' || name.trim().length === 0) {
      throw new ValidationError('Branch name is required', 'name', name);
    }
    const description: unknown = request.description;
    if (description !== undefined && description !== null && typeof description !== 'string') {
      throw new ValidationError('Branch description must be a string', 'description', description);
    }

    const version: unknown = request.version;
    if (version !== undefined && !(Number.isSafeInteger(version) && (version as number) >= 0)) {
      throw new ValidationError('version must be a non-negative integer', 'version', version);
    }

    assertSafeGraphId(sourceGraphId);
    // Its original cannot be removed for good until the branch is made of it.
    return withGraphRead(sourceGraphId, 'branch', () => this.branchGraphNow(sourceGraphId, request, id, fill));
  }

  private async branchGraphNow(
    sourceGraphId: string,
    request: BranchGraphRequest,
    id?: string,
    fill?: BranchFill
  ): Promise<IGraph> {
    const { version } = request;
    const sourceGraph = await this.usableGraph(sourceGraphId, 'Source graph not found');

    const branchGraph = await this.graphRepository
      .branch(
        sourceGraphId,
        request.name.trim(),
        request.description?.trim(),
        ...((fill
          ? [version, id, fill]
          : id !== undefined
            ? [version, id]
            : version === undefined
              ? []
              : [version]) as [version?: number, id?: string, fill?: BranchFill])
      )
      .catch((error: unknown) => {
        if (isCancellation(error)) throw error;
        if (error instanceof AppError && !(error instanceof UnreadableRecordsError)) throw error;
        // Damaged records of the graph as it is now can be written past; those of an older version cannot.
        const wayOut =
          !(error instanceof UnreadableRecordsError) || error.passing
            ? ''
            : version === undefined
              ? ` ${wayPastDamage(error.records)}`
              : ' Branch from another version, or from the graph as it is now.';
        throw new DataCorruptionError(
          `No branch was made. ${error instanceof Error ? error.message : String(error)}${wayOut}`,
          undefined,
          undefined,
          undefined,
          undefined,
          error instanceof Error ? error : undefined
        );
      });
    // The events keep their ids, so the suggestions rejected in the source
    // stay rejected in the branch. Best effort: the branch is made, and losing
    // its feedback is not a reason to say it was not.
    try {
      await copySuggestionFeedback(this.dataDir, sourceGraphId, branchGraph.id);
    } catch (error) {
      this.logger.warn("The branch was made without its source's suggestion feedback", {
        sourceGraphId,
        branchGraphId: branchGraph.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (fill) {
      // Nobody can open it yet, so other requests (a cancel among them) are answered meanwhile.
      await this.onHeadReplaced?.(branchGraph.id, 'branch', { onProgress: fill.onProgress, yieldToOthers: true });
      return branchGraph.toJSON();
    }
    this.announce(branchGraph.id, {
      kind: 'graph',
      operation: 'create',
      name: branchGraph.name,
      summary:
        version === undefined
          ? `Branched “${sourceGraph.name}” as “${branchGraph.name}”`
          : `Branched version ${String(version)} of “${sourceGraph.name}” as “${branchGraph.name}”`,
    });
    await this.buildBranch(branchGraph.id);

    return branchGraph.toJSON();
  }

  /**
   * Merge a source graph into a target graph.
   *
   * A three-way merge: both heads are compared with the version they last had
   * in common (`findMergeBase`: the branch point, or the version the last merge
   * of the two took in). What one side changed, added or deleted applies by
   * itself; only a record both changed, or one side changed and the other
   * deleted, needs a choice (`mergeThreeWay`). Two graphs with no version in
   * common are merged two ways, and the result says so (`mode`, `warnings`):
   * nothing is deleted, and every difference is a conflict.
   *
   * Nothing is committed that would not hold together (`anomalies`), the
   * importer's own rules for the merged graph's export among them.
   *
   * Both parents are recorded exactly: the first parent is the target head the
   * merge was computed against (compare-and-swap guarded), and the second is the
   * source head it took in, which is where the next merge starts from. If the
   * target advances between the read and the commit, the commit is refused and
   * the merge recomputed -- or, when the caller named the versions its preview
   * compared, answered as `stale` with a fresh preview.
   *
   * `caller` is the API key that asks: a few of its previews run at once.
   */
  async mergeGraph(targetGraphId: string, request: MergeGraphRequest, caller?: string): Promise<MergeResult> {
    if (request.sourceGraphId === targetGraphId) {
      throw new ValidationError('A graph cannot be merged into itself', 'sourceGraphId', request.sourceGraphId);
    }
    assertSafeGraphId(targetGraphId);
    const { sourceGraphId } = request;
    if (typeof sourceGraphId === 'string') assertSafeGraphId(sourceGraphId);
    const merge = () => withGraphRead(sourceGraphId, 'merge', () => this.mergeGraphNow(targetGraphId, request));
    if (request.dryRun) {
      // A preview writes nothing, so it waits for no one, unless it is asked
      // what became of a merge that may be running: that is known only once
      // the changes to the target that came before it are done.
      if (request.afterWrites) await withGraphWrite(targetGraphId, async () => undefined);
      return this.previews.run(() => withGraphRead(targetGraphId, 'merge', merge), caller);
    }
    // The only write on the target, from the head it is computed against (and
    // held to the versions expected) to the live store it leaves.
    return withGraphWrite(targetGraphId, merge);
  }

  private async mergeGraphNow(targetGraphId: string, request: MergeGraphRequest): Promise<MergeResult> {
    const targetGraph = await this.usableGraph(targetGraphId, 'Target graph not found');
    const sourceGraph = await this.usableGraph(request.sourceGraphId, 'Source graph not found');

    // Reject malformed manual resolutions before doing any merge work, rather
    // than leave out what cannot be read and lose the choice it stood for.
    const invalidManualResolutions = findInvalidManualResolutions(request.manualResolutions);
    if (invalidManualResolutions.length > 0) {
      throw new ValidationError(
        'manualResolutions values must be "keep-source" or "keep-target"; ' +
          `invalid entries: ${invalidManualResolutions.join(', ')}`,
        'manualResolutions',
        request.manualResolutions
      );
    }
    for (const field of ['expectedTargetVersion', 'expectedSourceVersion'] as const) {
      const expected: unknown = request[field];
      if (
        expected !== undefined &&
        expected !== null &&
        !(Number.isSafeInteger(expected) && (expected as number) >= 0)
      ) {
        throw new ValidationError(`${field} must be a version number, or null for a graph with none`, field, expected);
      }
    }

    for (let attempt = 0; attempt < MAX_MERGE_ATTEMPTS; attempt++) {
      const plan = await this.planMerge(targetGraph, sourceGraph, request);
      const { conflicts, anomalies } = plan;
      const report: MergeResult = {
        success: false,
        conflicts,
        anomalies,
        mode: plan.mode,
        base: plan.base,
        targetVersion: plan.targetVersion,
        sourceVersion: plan.sourceVersion,
        summary: countChanges(plan.changes),
        changes: describeChanges(plan.changes, plan.before, plan.merged),
        warnings: plan.warnings,
        ...(plan.upToDate ? { upToDate: true } : {}),
      };

      const moved =
        (request.expectedTargetVersion !== undefined && request.expectedTargetVersion !== plan.targetVersion) ||
        (request.expectedSourceVersion !== undefined && request.expectedSourceVersion !== plan.sourceVersion);
      if (moved) return { ...report, stale: true, ...(request.dryRun ? { dryRun: true } : {}) };

      if (request.dryRun) {
        // Report what a real merge would find without committing anything. This
        // is checked before the manual-resolution requirement because a preview
        // resolves nothing: requiring a resolution map here would force the
        // caller to decide before it has seen the conflicts.
        const clean = conflicts.length === 0 && anomalies.length === 0;
        return { ...report, success: clean, mergedGraph: clean ? targetGraph.toJSON() : undefined, dryRun: true };
      }

      if (anomalies.length > 0) return report;

      // Every conflict needs a choice: its own under `manual`, or a strategy for
      // all of them. With none named, defaulting to either side would silently
      // discard the other side's edits. A merge with no conflicts needs none.
      const strategy = request.conflictResolution;
      const settled =
        strategy === 'manual'
          ? conflicts.every((conflict) =>
              isManualResolution(ownValue(request.manualResolutions, recordKey(conflict.entityType, conflict.entityId)))
            )
          : strategy === 'keep-source' || strategy === 'keep-target';
      if (conflicts.length > 0 && !settled) return report;

      // Everything in the source is here already: there is nothing to record.
      if (plan.upToDate && isEmpty(plan.changes)) {
        return { ...report, success: true, mergedGraph: targetGraph.toJSON() };
      }

      try {
        // The expected parent makes the merge commit's first parent exactly the
        // target version diffed above. Version numbers are allocated per graph,
        // so the second parent carries the graph id; without it the recorded
        // version number would not identify anything. If the target moved, the
        // repository refuses and we recompute from its new head.
        const versionRef = await this.graphRepository.commitChanges(
          targetGraphId,
          plan.changes,
          'merge',
          `Merged “${sourceGraph.name}”`,
          undefined,
          { graphId: request.sourceGraphId, version: plan.sourceVersion },
          plan.targetVersion
        );

        await this.onHeadReplaced?.(targetGraphId, 'merge');
        const updatedGraph = await this.graphRepository.findById(targetGraphId);

        return {
          ...report,
          success: true,
          anomalies: [],
          mergedGraph: updatedGraph?.toJSON(),
          newVersion: versionRef.version,
        };
      } catch (error) {
        if (error instanceof StaleVersionError) {
          // The target advanced after we read it. Recompute against the new
          // head rather than recording a parent we did not diff; a caller that
          // named the version it previewed is told on the next pass.
          continue;
        }
        throw error;
      }
    }

    throw new ValidationError(
      `Merge aborted: the target graph changed on every attempt (${MAX_MERGE_ATTEMPTS}); retry the merge`,
      'sourceGraphId'
    );
  }

  /** Work a merge out against both graphs as they are now, writing nothing. */
  private async planMerge(targetGraph: Graph, sourceGraph: Graph, request: MergeGraphRequest): Promise<MergePlan> {
    // Read both heads first, then check out exactly those versions. The
    // versions the merge records as parents are the versions it diffed, not
    // whatever the graphs happen to be at when the commit lands.
    const targetHead = await this.graphRepository.getLatestVersion(targetGraph.id);
    const sourceHead = await this.graphRepository.getLatestVersion(sourceGraph.id);
    const targetVersion = targetHead?.version ?? null;
    const sourceVersion = sourceHead?.version ?? null;

    // Read whole and strictly: a record left out because its object cannot be
    // read would be taken for a deleted one. What the graphs share is read once.
    const held = new Map<string, Record<string, unknown>>();
    const read = async (graphId: string, version: number | null): Promise<ResolvedGraphData> => {
      if (version === null) return this.graphRepository.checkout(graphId);
      if (!this.graphRepository.checkoutSharing) return this.graphRepository.checkout(graphId, version);
      try {
        return await this.graphRepository.checkoutSharing(graphId, version, held);
      } catch (error) {
        if (isCancellation(error)) throw error;
        throw new DataCorruptionError(
          `The merge was refused: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    };
    const targetData = await read(targetGraph.id, targetVersion);
    let sourceData = await read(sourceGraph.id, sourceVersion);
    // A request that is out of time stops here rather than work on for nobody.
    checkpoint();

    const found = await findMergeBase(
      this.graphRepository,
      { graphId: targetGraph.id, version: targetVersion ?? -1 },
      { graphId: sourceGraph.id, version: sourceVersion ?? -1 }
    );
    let bases: ResolvedGraphData[] | null = null;
    let reason = found.found ? null : found.reason;
    if (found.found) {
      try {
        bases = [];
        for (const { readFrom } of found.points) {
          bases.push(
            readFrom.version < 0
              ? { events: {}, arcs: {}, relationships: {}, pressures: {} }
              : await read(readFrom.graphId, readFrom.version)
          );
        }
      } catch (error) {
        if (isCancellation(error)) throw error;
        // The common version is damaged: nobody can say who changed what.
        bases = null;
        reason = 'unreadable';
      }
    }

    // Both sides moved the shared dates to one place: that is where they are compared.
    const together = found.found && found.bothMoved ? movesBetween(found.bothMoved.from, found.bothMoved.to) : null;
    if (bases && together && together.length > 0) bases = bases.map((base) => withDatesMoved(base, together));

    // What the app itself says of a pressure is no edit: said in the target's calendars on every side.
    const calendarOf = async (graphId: string, version: number | null): Promise<WorldCalendarSet | null> =>
      version === null || version < 0 ? null : this.graphRepository.calendarAt(graphId, version);
    const said = await sentencesAsOne({ data: targetData, calendar: storedCalendarSet(targetGraph.calendar) }, [
      { data: sourceData, calendar: () => calendarOf(sourceGraph.id, sourceVersion) },
      ...(bases && found.found
        ? bases.map((data, index) => {
            const { graphId, version } = found.points[index]!.readFrom;
            return { data, calendar: () => calendarOf(graphId, version) };
          })
        : []),
    ]);
    sourceData = said[0]!;
    if (bases) bases = said.slice(1);

    checkpoint();

    // A blended payload can change any field of the record it resolves, so it
    // is read and checked before it is applied. Only a manual merge reads the
    // map at all: a leftover entry in a `keep-source` request is ignored.
    const strategy = request.conflictResolution;
    const calendar = storedCalendarSet(targetGraph.calendar) ?? undefined;
    const problems: string[] = [];
    const choose = (key: string, conflict: MergeConflict | undefined): ManualResolution | undefined => {
      if (strategy === 'manual') {
        const choice = ownValue(request.manualResolutions, key);
        if (!isManualResolution(choice)) return undefined;
        if (typeof choice === 'string') return choice;
        const blended = readBlend(key, choice.value, conflict, calendar);
        problems.push(...blended.problems);
        return { strategy: 'merged', value: blended.value };
      }
      return conflict && (strategy === 'keep-source' || strategy === 'keep-target') ? strategy : undefined;
    };
    const result = mergeThreeWay({
      bases,
      ...(bases && found.found
        ? {
            deletedLinks: {
              target: linksDeletedAlone(found.lines.target, bases[0], targetData),
              source: linksDeletedAlone(found.lines.source, bases[0], sourceData),
            },
          }
        : {}),
      target: targetData,
      source: sourceData,
      targetGraphId: targetGraph.id,
      sourceGraphId: sourceGraph.id,
      choose,
    });
    if (problems.length > 0) {
      throw new ValidationError(
        `The merge was refused: ${problems.join('. ')}`,
        'manualResolutions',
        request.manualResolutions,
        problems
      );
    }

    const sameCalendars = calendarsAgree(
      storedCalendarSet(targetGraph.calendar),
      storedCalendarSet(sourceGraph.calendar)
    );
    const somethingToMerge = result.conflicts.length > 0 || !isEmpty(result.changes);
    if (found.datesMoved.length > 0 && !sameCalendars && somethingToMerge) {
      throw calendarsRefusal(targetGraph, sourceGraph, found.datesMoved);
    }

    const anomalies = this.detectMergeAnomalies(result.merged, result.changes, targetData);
    const warnings: MergeWarning[] = [];
    if (reason) warnings.push(twoWayWarning(reason, targetGraph.name, sourceGraph.name));
    for (const { graphId, missing } of found.gaps) {
      const name = [targetGraph, sourceGraph].find(({ id }) => id === graphId)?.name;
      warnings.push({
        code: 'HISTORY_INCOMPLETE',
        message:
          `${missing === 1 ? 'A version' : `${missing} versions`} of ${name ? `“${name}”` : 'a graph both were made from'} ` +
          'cannot be read. If one of them was a merge, this merge may bring back or undo what it settled: check the ' +
          'changes before merging.',
      });
    }
    if (!sameCalendarSet(storedCalendarSet(targetGraph.calendar), storedCalendarSet(sourceGraph.calendar))) {
      warnings.push(calendarWarning(targetGraph, sourceGraph));
    }
    if (this.exportProblems && !isEmpty(result.changes)) {
      const now = await this.exportProblems(targetGraph, result.merged);
      // A problem the target has already is not this merge's doing, and refusing
      // every merge for it would make the graph unmergeable rather than repair it.
      // Both with the faults that a record's first one, or its arc's, hides:
      // a graph with nothing to settle has none.
      const [hidden, had] =
        now.length > 0
          ? [
              await this.exportProblems(targetGraph, result.merged, true),
              [
                ...(await this.exportProblems(targetGraph, targetData)),
                ...(await this.exportProblems(targetGraph, targetData, true)),
              ],
            ]
          : [[], []];
      const { made } = problemsMade([...now, ...hidden], had);
      const { kept } = problemsMade(now, had);
      const said = new Set(anomalies.map((anomaly) => anomaly.type));
      for (const { rule, entityType, entityId, message } of made) {
        // Named above already, in the terms of the merge.
        if (SAID_BY_THE_MERGE[rule]?.some((type) => said.has(type))) continue;
        anomalies.push({ type: 'invalid_export', message, details: { rule, entityType, entityId } });
      }
      if (kept > 0) {
        warnings.push({
          code: 'TARGET_ALREADY_INVALID',
          message:
            `“${targetGraph.name}” already has ${kept === 1 ? 'a problem' : `${kept} problems`} that its export has to ` +
            `change or leave out ${kept === 1 ? 'a record' : 'records'} for. The merge leaves this as it is.`,
        });
      }
    }

    return {
      targetVersion,
      sourceVersion,
      before: targetData,
      merged: result.merged,
      changes: result.changes,
      conflicts: result.conflicts,
      anomalies,
      warnings,
      mode: bases ? 'three-way' : 'two-way',
      base: bases && found.found ? found.points.map(({ graphId, version }) => ({ graphId, version })) : null,
      upToDate: found.found && found.upToDate,
    };
  }

  /**
   * Get the full data for a graph at its head, or at `version`. For showing:
   * a record that cannot be read is left out, and named in `unreadable`.
   */
  async getGraphData(
    graphId: string,
    version?: number
  ): Promise<ResolvedGraphData & { unreadable: UnreadableRecord[] }> {
    assertSafeGraphId(graphId);
    return withGraphRead(graphId, 'read', async () => {
      await this.usableGraph(graphId);
      const unreadable: UnreadableRecord[] = [];
      const data = await this.graphRepository.checkout(graphId, version, { unreadable });
      return { ...data, unreadable };
    });
  }

  /** Where a branch departs from the graph it was made from (see `branchDivergence.ts`), in the dates of either. */
  async getBranchDivergence(graphId: string, dates: DivergenceDates = 'branch'): Promise<BranchDivergence> {
    const branch = await this.usableGraph(graphId);
    if (branch.parentGraphId)
      await this.usableGraph(branch.parentGraphId, 'The graph this branch was made from was not found');
    return branchDivergence(this.graphRepository, branch, dates);
  }

  /**
   * {@link getGraphData} with the calendars its dates are in: the ones the
   * graph had at that version, since a later change of calendar may have moved
   * every date of the graph.
   */
  async getDatedGraphData(
    graphId: string,
    version?: number
  ): Promise<{
    data: Awaited<ReturnType<GraphService['getGraphData']>>;
    calendar: WorldCalendarSet | null;
  }> {
    assertSafeGraphId(graphId);
    return withGraphRead(graphId, 'read', async () => {
      const graph = await this.usableGraph(graphId);
      const at = version ?? (await this.graphRepository.getLatestVersion(graphId))?.version;
      const data = await this.getGraphData(graphId, at);
      return {
        data,
        calendar: at === undefined ? (graph.calendar ?? null) : await this.graphRepository.calendarAt(graphId, at),
      };
    });
  }

  /**
   * Commit changes to a graph
   */
  async commitChanges(
    graphId: string,
    changes: EntityChanges,
    operation: VersionOperation,
    description?: string,
    userId?: string
  ): Promise<VersionRef> {
    await this.usableGraph(graphId);

    const versionRef = await this.graphRepository.commitChanges(graphId, changes, operation, description, userId);
    await this.onHeadReplaced?.(graphId, 'commit');
    return versionRef;
  }

  /**
   * Run garbage collection on a graph, or wait for the one that is running.
   * One that takes longer than a request waits goes on without it.
   */
  async gcGraph(graphId: string): Promise<{ removedObjects: number; freedBytes: number }> {
    await this.usableGraph(graphId);

    const run = withGraphRead(graphId, 'collection', () => this.graphRepository.gc(graphId));
    await this.ended(run, this.collectionWaitMs, () => new CollectionInProgressError(COLLECTION_RETRY_SECONDS));
    return run;
  }

  /** What a graph takes on disk. */
  async getStorage(graphId: string): Promise<GraphStorage> {
    await this.usableGraph(graphId);

    const live = `${GRAPHS_LIVE_DIRECTORY}/${graphId}.json`;
    return this.graphRepository.getStorage(graphId, [live, syncedSidecarPath(live)]);
  }

  // Private helper methods

  /**
   * What would not hold together in the merged graph. Arcs and pressures are
   * checked too, because they carry references: an arc names its parent, a
   * pressure the events and arcs it rests on. A blended payload can move those.
   */
  private detectMergeAnomalies(
    merged: ResolvedGraphData,
    changes: EntityChanges,
    target: ResolvedGraphData
  ): MergeAnomaly[] {
    const found = this.findAnomalies(merged, changes, target);
    if (found.length === 0) return found;
    // A record the merge changes may have been wrong in the target already, and in the same way.
    const all = (['event', 'arc', 'relationship', 'pressure'] as const).flatMap((type) =>
      Object.entries(target[`${type}s`]).map(([id, data]) => ({ type, id, data }))
    );
    const nothing: ResolvedGraphData = { events: {}, arcs: {}, relationships: {}, pressures: {} };
    // An inversion is one link's, and the merge's only when the cause now follows its effect by more.
    const identity = ({ type, details }: MergeAnomaly): string =>
      JSON.stringify([type, type === 'temporal_inversion' ? details?.relationshipId : details]);
    const gap = ({ details }: MergeAnomaly): bigint => gapOf(details?.causeTimestamp, details?.effectTimestamp);
    const held = new Map(
      this.findAnomalies(target, { added: all, modified: [], deleted: [] }, nothing).map((each) => [
        identity(each),
        each,
      ])
    );
    return found.filter((each) => {
      const was = held.get(identity(each));
      return !was || (each.type === 'temporal_inversion' && gap(each) > gap(was));
    });
  }

  /** The anomalies that rest on what `changes` names; a loop `before` holds as it is, is not among them. */
  private findAnomalies(merged: ResolvedGraphData, changes: EntityChanges, before: ResolvedGraphData): MergeAnomaly[] {
    const anomalies: MergeAnomaly[] = [];
    const candidateEvents = merged.events;
    const candidateRels = merged.relationships;
    const candidateArcs = merged.arcs;
    const candidatePressures = merged.pressures;

    // Which entities the merge changed. A relationship's checks below are
    // scoped to these: a causal problem that was already in the target is not
    // this merge's doing, and refusing every merge because of it would make
    // the graph unmergeable rather than repairing it. (Editing an event's
    // timestamp can leave an inversion behind, because the paradox check only
    // runs when a link is created.)
    const changedRelIds = new Set([
      ...changes.added.filter((c) => c.type === 'relationship').map((c) => c.id),
      ...changes.modified.filter((c) => c.type === 'relationship').map((c) => c.id),
    ]);
    const changedEventIds = new Set([
      ...changes.added.filter((c) => c.type === 'event').map((c) => c.id),
      ...changes.modified.filter((c) => c.type === 'event').map((c) => c.id),
      ...changes.deleted.filter((c) => c.type === 'event').map((c) => c.id),
    ]);

    // 1. Causal cycles, which only links between events at one moment can close:
    // any other link moves forward in time, or is an inversion and said below.
    for (const cycle of causalCycles(merged, before)) {
      anomalies.push({
        type: 'causal_cycle',
        message: `Causal cycle detected: ${cycle.join(' -> ')}`,
        details: { cycle },
      });
    }

    for (const [relId, rel] of Object.entries(candidateRels)) {
      const [causeId, effectId] = linkEnds(rel);
      if (causeId && causeId === effectId && changedRelIds.has(relId)) {
        anomalies.push({
          type: 'causal_cycle',
          message: `Self-causation detected: event ${causeId} cannot cause itself`,
          details: { relationshipId: relId, cycle: [causeId, effectId] },
        });
      }
    }

    // 2. Temporal inversions & orphan checks
    for (const [relId, rel] of Object.entries(candidateRels)) {
      const [causeId, effectId] = linkEnds(rel);
      if (!causeId || !effectId) continue;

      // The relationship itself changed, or one of its endpoints did: a
      // merged event's new timestamp can invert a relationship nobody touched.
      const affectedByMerge = changedRelIds.has(relId) || changedEventIds.has(causeId) || changedEventIds.has(effectId);
      if (!affectedByMerge) continue;

      const cause = candidateEvents[causeId];
      const effect = candidateEvents[effectId];

      if (!cause || !hasOwn(candidateEvents, causeId)) {
        anomalies.push({
          type: 'orphan_relationship',
          message: `Causal relationship ${relId} references non-existent cause event ${causeId}`,
          details: { relationshipId: relId, missingEventId: causeId },
        });
      }
      if (!effect || !hasOwn(candidateEvents, effectId)) {
        anomalies.push({
          type: 'orphan_relationship',
          message: `Causal relationship ${relId} references non-existent effect event ${effectId}`,
          details: { relationshipId: relId, missingEventId: effectId },
        });
      }

      if (cause && effect) {
        // Read as every stored time is, exactly (a deep-time graph's dates
        // are not a Date's).
        const causeTime = toAxisTime(cause.timestamp || cause.time);
        const effectTime = toAxisTime(effect.timestamp || effect.time);
        // The rule lives in `@/utils/causalOrder`, which every other path
        // uses too, so a graph the importer accepts cannot be refused here.
        if (causeTime !== null && effectTime !== null && isTemporalInversion(causeTime, effectTime)) {
          const causeDesc = shortName(String(cause.description || cause.id || causeId));
          const effectDesc = shortName(String(effect.description || effect.id || effectId));
          anomalies.push({
            type: 'temporal_inversion',
            message: `Temporal paradox: cause "${causeDesc}" occurs after effect "${effectDesc}"`,
            details: {
              relationshipId: relId,
              causeId,
              effectId,
              causeTimestamp: cause.timestamp,
              effectTimestamp: effect.timestamp,
            },
          });
        }
      }
    }

    // 3. References from arcs and pressures must survive the merge.
    //
    // A relationship's references are checked above, but an arc names its
    // parent arc and a pressure names the events and arcs it rests on. A
    // blended payload can point any of those at an entity that does not
    // exist, which would leave the merged graph referring to nothing.
    //
    // Only entities the merge CHANGED are checked. A reference that was
    // already dangling in the target is not this merge's doing -- deleting an
    // event cascades to relationships but not to pressures, so a graph can
    // carry one -- and refusing every merge because of it would make the
    // graph unmergeable rather than repairing it.
    const changedArcIds = new Set([
      ...changes.added.filter((c) => c.type === 'arc').map((c) => c.id),
      ...changes.modified.filter((c) => c.type === 'arc').map((c) => c.id),
    ]);
    const changedPressureIds = new Set([
      ...changes.added.filter((c) => c.type === 'pressure').map((c) => c.id),
      ...changes.modified.filter((c) => c.type === 'pressure').map((c) => c.id),
    ]);

    for (const arcId of changedArcIds) {
      const arc = candidateArcs[arcId];
      if (!arc) continue;
      const parentId = arc.parent_arc_id;

      // A missing parent is fine (a root arc); a parent that is not an id at
      // all is not.
      if (parentId === undefined || parentId === null) continue;
      if (typeof parentId !== 'string') {
        anomalies.push({
          type: 'orphan_reference',
          message: `Arc ${arcId} has a parent that is not an arc id: ${String(parentId)}`,
          details: { entityType: 'arc', entityId: arcId, missingEntityId: String(parentId) },
        });
        continue;
      }
      if (parentId.length === 0 || !hasOwn(candidateArcs, parentId)) {
        anomalies.push({
          type: 'orphan_reference',
          message: `Arc ${arcId} references non-existent parent arc ${parentId}`,
          details: { entityType: 'arc', entityId: arcId, missingEntityId: parentId },
        });
      }
    }

    for (const pressureId of changedPressureIds) {
      const pressure = candidatePressures[pressureId];
      if (!pressure) continue;

      const evidenceEventIds = pressure.evidence_event_ids;
      if (Array.isArray(evidenceEventIds)) {
        for (const eventId of evidenceEventIds) {
          if (typeof eventId === 'string' && eventId.length > 0 && hasOwn(candidateEvents, eventId)) {
            continue;
          }
          anomalies.push({
            type: 'orphan_reference',
            message: `Pressure ${pressureId} references non-existent event ${String(eventId)}`,
            details: { entityType: 'pressure', entityId: pressureId, missingEntityId: String(eventId) },
          });
        }
      }

      const affectedArcIds = pressure.affected_arc_ids;
      if (Array.isArray(affectedArcIds)) {
        for (const arcId of affectedArcIds) {
          if (typeof arcId === 'string' && arcId.length > 0 && hasOwn(candidateArcs, arcId)) {
            continue;
          }
          anomalies.push({
            type: 'orphan_reference',
            message: `Pressure ${pressureId} references non-existent arc ${String(arcId)}`,
            details: { entityType: 'pressure', entityId: pressureId, missingEntityId: String(arcId) },
          });
        }
      }
    }

    // 4. The arc hierarchy must stay acyclic.
    //
    // `ImportService` refuses a circular arc hierarchy, so a merge that
    // creates one would produce a graph that can no longer be exported and
    // re-imported.
    const arcCycle = this.detectArcHierarchyCycle(candidateArcs, changedArcIds, before.arcs);
    if (arcCycle) {
      anomalies.push({
        type: 'arc_cycle',
        message: `Circular arc reference detected: ${arcCycle.join(' → ')}`,
        details: { cycle: arcCycle },
      });
    }

    return anomalies;
  }

  /**
   * Find a cycle in the arc hierarchy, if the merge created one.
   *
   * Only arcs the merge changed can start a cycle, so the walk starts there. A
   * loop whose arcs all have the same parents in the target is not the merge's.
   */
  private detectArcHierarchyCycle(
    candidateArcs: Record<string, Record<string, unknown>>,
    changedArcIds: Set<string>,
    targetArcs: Record<string, Record<string, unknown>>
  ): string[] | null {
    const parentIn = (arcs: Record<string, Record<string, unknown>>, id: string): string | null =>
      hasOwn(arcs, id) ? parentOfArc(arcs[id]) : null;
    for (const startId of changedArcIds) {
      const path: string[] = [];
      const seen = new Set<string>();
      let currentId: string | undefined = startId;

      while (currentId !== undefined) {
        if (seen.has(currentId)) {
          const loop = path.slice(path.indexOf(currentId));
          if (loop.every((id) => parentIn(candidateArcs, id) === parentIn(targetArcs, id))) break;
          return [...loop, currentId];
        }
        seen.add(currentId);
        path.push(currentId);

        // Its parent, however it is recorded: the app writes it in the metadata.
        if (!hasOwn(candidateArcs, currentId)) break;
        currentId = parentOfArc(candidateArcs[currentId]) ?? undefined;
      }
    }

    return null;
  }
}
