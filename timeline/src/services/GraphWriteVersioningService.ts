/**
 * Bridges the live entity stores (EventRepository / ArcRepository / CausalService)
 * to the content-addressed version store (GraphRepository -> VersionRepository).
 *
 * Before this service existed the two stores were disconnected: every normal API
 * write landed in the live store, while ExportService and the version history read
 * exclusively from the version store, which only ImportService and GraphService
 * ever wrote to. A graph built through the UI therefore exported as empty.
 *
 * This is the single place where a live entity is mapped onto the version-store
 * `{ type, id, data }` shape and committed to the graph the caller names. The
 * graph id is an explicit parameter of every public method: the service does not
 * consult the active-graph pointer, because a service that chooses its own target
 * is exactly how a request scoped to graph B ended up versioning into graph A.
 *
 * The event and relationship data shapes deliberately mirror
 * ImportService.commitImport so that versions produced by an import and by a
 * live write are interchangeable. The arc shape mirrors it too, with one
 * unavoidable exception: the live `Arc` model carries no `parent_arc_id`
 * (hierarchy is derived temporally), so a live arc cannot supply one. See
 * `arcToVersionData`.
 *
 * The shared `commit` path is a caller of `GraphRepository.commitChanges`, but
 * it is not the only caller outside import and merge: the public
 * `GraphService.commitChanges` wrapper calls the same repository method too
 * (only tests exercise it today). The "single caller" phrasing in the original
 * commit message for this service was inaccurate.
 */

import { toAxisTime } from '@althistory/calendar';
import { GraphRepository } from '@/repositories/GraphRepository';
import { EntityChanges, TreeSelection, hashOfRecord } from '@/repositories/VersionRepository';
import type { UnreadableRecord, VersionRef } from '@/models/Graph';
import { EntityType } from '@/models/Graph';
import { Event } from '@/models/Event';
import { Arc } from '@/models/Arc';
import { NotFoundError, UnreadableRecordsError, ValidationError, wayPastDamage } from '@/utils/errors';
import { createLogger, ILogger } from '@/utils/logger';
import type { CausalService, StoredCausalRelationship } from './CausalService';
import type { ChangeBody, ChangedEntity, ChangeRecord } from './ChangeFeedService';
import {
  type WorldCalendarSet,
  dateCalendarOf,
  datePrecisionOf,
  formatHistoricalDateAt,
  storedCalendarSet,
} from '@althistory/calendar';

/** A write to a live entity that should be reflected in one named graph's version. */
export type EntityWriteOperation = 'create' | 'update';

export interface GraphWriteVersioningConfig {
  graphRepository: GraphRepository;
  logger?: ILogger;
  /**
   * Where a committed entity write is announced to the live change feed. The
   * live store already holds the change by the time this service is asked to
   * record it, so the announcement means "refetch and you will see it".
   */
  changeFeed?: { publish(graphId: string, body: ChangeBody): ChangeRecord };
  /**
   * Told each version this service commits. The live store already holds the
   * write the version records, so the store can note that it holds the
   * version too (`LocalGraphStore.advanceSyncedVersion`). A failure here is
   * logged; the version stands.
   */
  onCommitted?(graphId: string, version: VersionRef): Promise<void> | void;
}

/**
 * The version-store representation of a single entity write.
 *
 * `data` is omitted for deletes because a delete only needs the identity.
 */
interface VersionEntityWrite {
  type: EntityType;
  id: string;
  data?: Record<string, unknown>;
  /** For an update: `data` as it was before it. */
  before?: Record<string, unknown>;
}

/** Event -> version-store entity. Mirrors ImportService's event data shape. */
function eventToVersionData(event: Event): Record<string, unknown> {
  return {
    id: event.id,
    description: event.description,
    actor: event.actor,
    target: event.target,
    timestamp: event.timestamp,
    metadata: event.metadata,
  };
}

/**
 * Arc -> version-store entity.
 *
 * Mirrors ImportService's arc data shape on every field the live `Arc` model
 * actually has. `parent_arc_id` is intentionally absent: neither `Arc` nor
 * `CreateArcRequest` declares it, and the live store derives arc hierarchy from
 * `level` plus temporal containment, so there is no parent id to persist.
 * ImportService writes `parent_arc_id` because imported data carries it; a live
 * arc persists without the field rather than fabricating a null. This is why the
 * two arc shapes are interchangeable in every field except an absent optional
 * one, not literally identical.
 */
function arcToVersionData(arc: Arc): Record<string, unknown> {
  return {
    id: arc.id,
    name: arc.name,
    description: arc.description,
    start_time: arc.start_time,
    end_time: arc.end_time,
    level: arc.level,
    metadata: arc.metadata,
  };
}

/** Causal relationship -> version-store entity. Mirrors ImportService's relationship shape. */
function relationshipToVersionData(relationship: StoredCausalRelationship): Record<string, unknown> {
  return {
    id: relationship.id,
    cause_event_id: relationship.cause_event_id,
    effect_event_id: relationship.effect_event_id,
    weight: relationship.weight,
    evidence: relationship.evidence,
    confidence: relationship.confidence,
    relationship_type: relationship.relationship_type,
  };
}

/**
 * What Version history shows for a write. These used to be
 * `${operation} ${type} ${id}` ("create relationship local_179366…"), which
 * put internal ids in front of people. A summary names the entity by what a
 * person calls it; when the name cannot be read, it says what kind of thing
 * changed and still leaves the id out.
 */
const NAME_LIMIT = 80;

function quote(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim().replace(/\s+/g, ' ');
  if (!trimmed) return null;
  const clipped = trimmed.length > NAME_LIMIT ? `${trimmed.slice(0, NAME_LIMIT - 1).trimEnd()}…` : trimmed;
  return `“${clipped}”`;
}

function entityName(type: EntityType, data: Record<string, unknown> | undefined): string | null {
  if (!data) return null;
  return type === 'arc' ? quote(data.name) : quote(data.description);
}

function sameInstant(a: unknown, b: unknown): boolean {
  // Exactly, on the axis: two moments a second apart past ±285,000 years are two moments.
  const ta = toAxisTime(a);
  const tb = toAxisTime(b);
  return ta !== null && tb !== null ? ta === tb : a === b;
}

const NOUN: Record<EntityType, string> = {
  event: 'event',
  arc: 'arc',
  relationship: 'link',
  pressure: 'pressure',
};

const ARTICLE: Record<EntityType, string> = {
  event: 'an event',
  arc: 'an arc',
  relationship: 'a link',
  pressure: 'a pressure',
};

const VERB: Record<EntityWriteOperation | 'delete', string> = {
  create: 'Added',
  update: 'Edited',
  delete: 'Deleted',
};

/** The data a summary is written from; every field is optional. */
export interface EntityWriteContext {
  /** The entity as written (absent for a delete). */
  data?: Record<string, unknown>;
  /** The entity as the head held it before the write (update and delete). */
  previous?: Record<string, unknown>;
  /** For a link: its cause and effect events, as the head holds them. */
  cause?: Record<string, unknown>;
  effect?: Record<string, unknown>;
  /** For an event delete: how many links went with it. */
  cascadedLinks?: number;
  /** The graph's world calendars, so a moved date is named as the world names it. */
  calendar?: WorldCalendarSet;
}

/**
 * One line for Version history, e.g. "Added event “Census of 1851”",
 * "Moved “Battle of Hastings” to Oct 14, 1066", "Added link: “Census of 1851”
 * → “Clerks' protest”", "Deleted event “X” and its 2 links".
 */
export function describeEntityWrite(
  operation: EntityWriteOperation | 'delete',
  type: EntityType,
  context: EntityWriteContext = {}
): string {
  const verb = VERB[operation];

  if (type === 'relationship') {
    const cause = entityName('event', context.cause);
    const effect = entityName('event', context.effect);
    return cause && effect ? `${verb} link: ${cause} → ${effect}` : `${verb} a link`;
  }

  const current = context.data ?? context.previous;
  const name = entityName(type, current);
  if (!name) return `${verb} ${ARTICLE[type]}`;

  if (operation === 'update' && context.data && context.previous) {
    const before = context.previous;
    const after = context.data;
    if (type === 'event') {
      const moved = !sameInstant(before.timestamp, after.timestamp);
      const renamed = entityName(type, before) !== name;
      const otherChange = before.actor !== after.actor || before.target !== after.target;
      if (moved && !renamed && !otherChange) {
        // At the precision it is known to, in the calendar it was given in.
        const metadata = (after.metadata ?? undefined) as Record<string, unknown> | undefined;
        return `Moved ${name} to ${formatHistoricalDateAt(after.timestamp as string, datePrecisionOf(metadata), 'en-US', context.calendar ?? null, dateCalendarOf(metadata))}`;
      }
      if (renamed && !moved && !otherChange) {
        return `Renamed event ${entityName(type, before)} to ${name}`;
      }
    }
    if (type === 'arc' && entityName(type, before) !== name) {
      return `Renamed arc ${entityName(type, before)} to ${name}`;
    }
  }

  if (operation === 'delete' && type === 'event' && context.cascadedLinks) {
    const links = context.cascadedLinks === 1 ? 'its link' : `its ${context.cascadedLinks} links`;
    return `Deleted event ${name} and ${links}`;
  }

  return `${verb} ${NOUN[type]} ${name}`;
}

/** One write a batch made that took effect, as the live feed announces it. */
export interface BatchStep {
  operation: EntityWriteOperation | 'delete';
  type: 'event' | 'arc' | 'relationship';
  id: string;
}

/**
 * The entities a batch touched, as the live store holds them once it is done.
 * An entity the store no longer has is `null`. Links are keyed by their two
 * events, which is how the batch routes name them, with every link the store
 * now holds between the two.
 */
export interface BatchLiveState {
  events?: Map<string, Event | null>;
  arcs?: Map<string, Arc | null>;
  links?: Array<{ cause_event_id: string; effect_event_id: string; live: StoredCausalRelationship[] }>;
  /**
   * The batch deleted an event or a link. Its version then has to find every
   * head link that went with it, so every link object must be readable; a
   * batch that only creates or edits needs just the links it touched.
   *
   * Contract of `links`: a pair's `live` links are written, and by default
   * nothing else on the pair is looked at (a batch that only creates or edits
   * links reads just the link objects it names). A head link on a touched pair
   * that the store no longer holds is removed only when every link is read:
   * `deletesLinks`, a deleted event, or `recordBatch`'s `reconcilePairs`.
   */
  deletesLinks?: boolean;
  /**
   * The parent the arc hierarchy decided for each arc it wrote (null: none), so
   * the version records what was decided and not what the overlay can infer.
   */
  parents?: ReadonlyMap<string, string | null>;
  /**
   * Fields the live models do not carry but the version store keeps (an
   * entity's `sourceRef`), keyed `type:id`, laid over what is written for that
   * entity. For an importer that writes the live store and must not lose them.
   */
  versionOnly?: ReadonlyMap<string, Record<string, unknown>>;
  /**
   * Pressures to write, by id, whole. They live in the version store only, so
   * a batch that brings some (an import) hands them over here.
   */
  pressures?: ReadonlyMap<string, Record<string, unknown>>;
  /**
   * Links with an end in another graph, by id, whole. The live store does not
   * hold them (the sync cannot rebuild a link to another graph's event), so a
   * batch that brings some (an import) hands them over here, as it does
   * pressures. One with the id of a head link replaces it.
   */
  crossGraphLinks?: ReadonlyMap<string, Record<string, unknown>>;
  /**
   * Ids of links among `links` that the batch wrote anew in place of the
   * head's (an import's): each is written as the live store holds it, not laid
   * over the head's, so a graph id the replaced link had is not kept.
   */
  replacedLinks?: ReadonlySet<string>;
  /** Ids of head links the live store does not hold that the batch deleted (`headOnlyLink`). */
  headOnlyLinks?: ReadonlySet<string>;
}

/** Whether a head link's end is in another graph than `graphId` (its event is not this graph's). */
function endElsewhere(link: Record<string, unknown>, end: 'cause' | 'effect', graphId: string): boolean {
  const named = link[end === 'cause' ? 'causeGraphId' : 'effectGraphId'];
  return typeof named === 'string' && named !== '' && named !== graphId;
}

/** A value as stored (JSON), with every object's keys in order, so two spellings of one value compare equal. */
function canonical(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === 'object') {
      return Object.fromEntries(
        Object.keys(v as Record<string, unknown>)
          .sort()
          .map((k) => [k, sort((v as Record<string, unknown>)[k])])
      );
    }
    return v;
  };
  return JSON.stringify(sort(JSON.parse(JSON.stringify(value ?? null))));
}

/** Whether a written entity's data is the data the head already holds, whatever the key order. */
function sameData(head: Record<string, unknown>, written: Record<string, unknown>): boolean {
  // No metadata and empty metadata say the same thing: an entity put back as it
  // was (from the live model, which holds `{}`) is not an edit.
  const bare = (data: Record<string, unknown>): Record<string, unknown> => {
    const { metadata, ...rest } = data;
    return metadata && typeof metadata === 'object' && Object.keys(metadata).length === 0 ? rest : data;
  };
  return canonical(bare(head)) === canonical(bare(written));
}

/**
 * Whether a live entity says something its head object does not, on the
 * fields the live model carries (head-only fields, such as an arc's
 * `parent_arc_id`, are not compared; instants compare as moments, not as
 * spellings). For the startup repair of a store from before the synced
 * record, which must not drop such an edit without saying so (#56).
 */
export function liveDiffersFromHead(
  type: 'event' | 'arc' | 'relationship',
  live: Event | Arc | StoredCausalRelationship,
  head: Record<string, unknown>
): boolean {
  const data =
    type === 'event'
      ? eventToVersionData(live as Event)
      : type === 'arc'
        ? arcToVersionData(live as Arc)
        : relationshipToVersionData(live as StoredCausalRelationship);
  const written = JSON.parse(JSON.stringify(data)) as Record<string, unknown>;
  const held: Record<string, unknown> = {};
  for (const key of Object.keys(written)) {
    held[key] =
      ['timestamp', 'start_time', 'end_time'].includes(key) && sameInstant(head[key], written[key])
        ? written[key]
        : head[key];
  }
  return !sameData(held, written);
}

/**
 * An arc's head-only `parent_arc_id`, as the edit leaves it:
 *
 *   - a parent the edit names in `metadata.parentArcId` (how the CLI, MCP
 *     and the generator record one, and how a PUT moves an arc) wins over a
 *     different one the head still holds, which the export would prefer --
 *     but only when the edit changed it: a `parentArcId` the head's own
 *     metadata already recorded is no move (`named` is undefined then). A
 *     renaming import, before it remapped the metadata too, left a stale one
 *     beside a remapped field, and an unrelated rename moved the arc;
 *   - none (null) once the arc is top level (level 0): a promoted arc that
 *     kept its parent made the export unimportable (ARC_HIERARCHY_VIOLATION).
 *
 * Nothing else is repaired. A level that does not fit under the parent is
 * judged before the rest of a subtree's moves land (a batch or two PUTs that
 * move the child first), and clearing the parent of an arc above level 0
 * never makes it valid, so it would only lose the parent. A parent deleted
 * from under the arc stays named too: the export reports it as an orphan,
 * and nothing here can make that valid either.
 */
function consistentParent(parent: unknown, level: unknown, named: unknown): unknown {
  const current = typeof named === 'string' && named !== '' ? named : parent;
  if (typeof current !== 'string' || current === '') return current;
  return level === 0 ? null : current;
}

/**
 * An arc's `parent_arc_id` as the hierarchy decided it: written where the head
 * records one, or wherever the arc now has a parent.
 */
function decideParent(data: Record<string, unknown>, parent: string | null | undefined): void {
  if (parent === undefined) return;
  if ('parent_arc_id' in data || parent !== null) data.parent_arc_id = parent;
}

/**
 * A live entity's projection laid over the data the head holds for it. The
 * live models carry fewer fields than the version store keeps (an arc has no
 * `parent_arc_id`, an event or a link no `sourceRef`, a link no cross-graph
 * ids), so writing the projection alone would drop them; a field the live
 * model has is the live model's.
 *
 * A head-only field whose meaning depends on a projected one is carried only
 * while it still agrees with it: an arc's `parent_arc_id` with its `level`
 * (`consistentParent`), a link's `causeGraphId`/`effectGraphId` with the
 * event ids they qualify. `sourceRef` says where the entity came from, which
 * no edit changes, so it is always kept.
 */
function overlay(
  type: EntityType,
  head: Record<string, unknown> | undefined,
  projection: Record<string, unknown>
): Record<string, unknown> {
  if (!head) return projection;
  const data: Record<string, unknown> = { ...head, ...projection };
  if (type === 'arc' && 'parent_arc_id' in head && !('parent_arc_id' in projection)) {
    const recordedParent = (metadata: unknown): unknown =>
      metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>).parentArcId : undefined;
    const named = recordedParent(projection.metadata);
    const moved = named !== recordedParent(head.metadata) ? named : undefined;
    data.parent_arc_id = consistentParent(head.parent_arc_id, data.level, moved);
    // A live store rebuilt from a head that records the parent in its field
    // only records it in the metadata too (LiveStoreSyncService): that is the
    // same parent, not an edit, so the head keeps its metadata as it was.
    const projected = projection.metadata;
    if (
      named !== undefined &&
      named === head.parent_arc_id &&
      recordedParent(head.metadata) === undefined &&
      projected &&
      typeof projected === 'object'
    ) {
      const { parentArcId: _same, ...rest } = projected as Record<string, unknown>;
      data.metadata = head.metadata === undefined && Object.keys(rest).length === 0 ? undefined : rest;
      if (data.metadata === undefined) delete data.metadata;
    }
  }
  if (type === 'relationship') {
    for (const [graphField, eventField] of [
      ['causeGraphId', 'cause_event_id'],
      ['effectGraphId', 'effect_event_id'],
    ] as const) {
      if (graphField in head && head[eventField] !== data[eventField]) delete data[graphField];
    }
  }
  return data;
}

/** Said of an edit that wrote a damaged record anew. */
const PAST_DAMAGE = ', whose stored record was damaged';

/**
 * What a record has in the version history only (`overlay` keeps it), in words.
 * An arc's place is there too, and is the live arc's as well unless it was
 * imported by a release that did not record it there.
 */
const HISTORY_ONLY: Record<EntityType, string> = {
  event: 'where it was imported from',
  arc: 'where it was imported from',
  relationship: 'where it was imported from, its metadata and what it refers to in other graphs',
  pressure: 'all of it',
};

/** A damaged record that an edit writes anew, and what that says of it. */
interface PastDamage {
  /** Added to the version's text. */
  said: string;
  /** For whoever made the edit, when something may have been lost with the record. */
  warning?: string;
}

/** Data as a stored object holds it. */
function asStored(data: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(data)) as Record<string, unknown>;
}

/** A read of the head for a write: one stopped by a damaged record says what to do about it. */
async function withWayOut<T>(read: Promise<T>): Promise<T> {
  try {
    return await read;
  } catch (error) {
    if (!(error instanceof UnreadableRecordsError)) throw error;
    // Nothing says that one is damaged which could not be read just now.
    throw error.passing
      ? error
      : new UnreadableRecordsError(error.graphId, error.records, { wayOut: wayPastDamage(error.records) });
  }
}

function isEmptyObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && Object.keys(value).length === 0;
}

/** Whether an arc's projection says which arc it is in (a top-level arc is in none). */
function saysParent(arc: Record<string, unknown>): boolean {
  const { parentArcId } = (arc.metadata ?? {}) as Record<string, unknown>;
  return arc.level === 0 || (typeof parentArcId === 'string' && parentArcId !== '');
}

/** How a write treats a commit that fails. */
export interface WriteOptions {
  /** For an update: the live entity as it was before it. It tells what a damaged record held (`editedHead`). */
  before?: Event | Arc | StoredCausalRelationship;
  /** Takes what the caller should be told of a write that was recorded (something may be lost with a damaged record). */
  warnings?: string[];
  /**
   * The caller undoes the live write when it cannot be versioned, so nothing
   * is announced for it: a watcher would be told of an entity that is gone.
   * The caller announces what its undo could not remove
   * (`announceNotVersioned`).
   */
  undoneOnFailure?: boolean;
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

/** "Edited 1 event, deleted 1 event, deleted 1 link, added 1 event": a version's changes, edits first, then deletes, then additions. */
function describeChanges(changes: EntityChanges): string {
  const parts: string[] = [];
  const groups: Array<[EntityWriteOperation | 'delete', Array<{ type: EntityType }>]> = [
    ['update', changes.modified],
    ['delete', changes.deleted],
    ['create', changes.added],
  ];
  for (const [operation, entities] of groups) {
    const byType = new Map<EntityType, number>();
    for (const entity of entities) byType.set(entity.type, (byType.get(entity.type) ?? 0) + 1);
    for (const [type, n] of byType) parts.push(`${VERB[operation].toLowerCase()} ${count(n, NOUN[type])}`);
  }
  if (parts.length === 0) return 'Changed nothing';
  const text = parts.join(', ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * An edit of the arc hierarchy as the live store now holds it: arcs written
 * (an arc and the descendants whose level moved with it, children lifted by a
 * delete), arcs removed, and the events a deleted arc let go of.
 */
export interface ArcEdit {
  /** The arc a person or program asked to edit, as it was: its edit writes past a damaged record of it (`editedHead`). */
  named?: Arc;
  updated: Arc[];
  deleted: string[];
  events?: Event[];
  /** The Version history line. */
  summary: string;
  /**
   * The parent each written arc ends with (null: none). Written to the
   * version's `parent_arc_id` where the head records one, so the version never
   * disagrees with the hierarchy that was decided.
   */
  parents?: ReadonlyMap<string, string | null>;
}

/** The two events of a link. */
export interface LinkPair {
  cause_event_id: string;
  effect_event_id: string;
}

/**
 * How a deletion names a link: by its two events (the oldest link between
 * them is meant), by its id, or by both (that link, if it is between them).
 */
export function readLinkName(cause: unknown, effect: unknown, id: unknown): { pair?: LinkPair; linkId?: string } {
  const given = (value: unknown): boolean => value !== undefined && value !== null && value !== '';
  if (id !== undefined && id !== null && (typeof id !== 'string' || id.trim() === '')) {
    throw new ValidationError('id must be the id of a link, as a non-empty string', 'id', id);
  }
  const linkId = id ?? undefined;
  if (linkId !== undefined && !given(cause) && !given(effect)) return { linkId };
  if (!given(cause) || !given(effect)) {
    throw new ValidationError('Name the link by its two events (its cause and its effect), by its id, or by both');
  }
  return { pair: { cause_event_id: cause as string, effect_event_id: effect as string }, linkId };
}

/**
 * The link a deletion names: `headOnly` when the version head holds it and the
 * live store does not (`GraphWriteVersioningService.headOnlyLink`), else its
 * two events. One named by its events alone that neither holds is left for the
 * live store to refuse.
 */
export async function linkToDelete(
  versioning: Pick<GraphWriteVersioningService, 'headOnlyLink'>,
  causalService: Pick<CausalService, 'getAllRelationships'>,
  graphId: string,
  { pair, linkId }: { pair?: LinkPair; linkId?: string },
  /** Links the same write deleted from the live store already. */
  deleted: Iterable<string> = []
): Promise<{ headOnly: string; pair?: undefined } | { headOnly?: undefined; pair: LinkPair }> {
  const live = (await causalService.getAllRelationships()) as StoredCausalRelationship[];
  const held = live.find(
    (link) =>
      (!pair || (link.cause_event_id === pair.cause_event_id && link.effect_event_id === pair.effect_event_id)) &&
      (linkId === undefined || link.id === linkId)
  );
  if (held) return { pair: { cause_event_id: held.cause_event_id, effect_event_id: held.effect_event_id } };
  const known = new Set([...live.map((link) => link.id), ...deleted]);
  const headOnly = await versioning.headOnlyLink(graphId, pair, linkId, known);
  if (headOnly !== undefined) return { headOnly };
  if (pair) return { pair };
  throw new NotFoundError(`Causal link ${linkId} not found`, 'CausalRelationship', linkId);
}

export class GraphWriteVersioningService {
  private readonly graphRepository: GraphRepository;
  private readonly logger: ILogger;
  private readonly changeFeed?: GraphWriteVersioningConfig['changeFeed'];
  private readonly onCommitted?: GraphWriteVersioningConfig['onCommitted'];

  constructor(config: GraphWriteVersioningConfig) {
    this.graphRepository = config.graphRepository;
    this.changeFeed = config.changeFeed;
    this.onCommitted = config.onCommitted;
    this.logger = config.logger ?? createLogger('GraphWriteVersioningService');
  }

  /** Record a created or updated event against one named graph. */
  async recordEvent(
    graphId: string,
    event: Event,
    operation: EntityWriteOperation,
    options: WriteOptions = {}
  ): Promise<void> {
    await this.commitWrite(
      graphId,
      {
        type: 'event',
        id: event.id,
        data: eventToVersionData(event),
        before: options.before && eventToVersionData(options.before as Event),
      },
      operation,
      options
    );
  }

  /** Record a created or updated arc against one named graph. */
  async recordArc(
    graphId: string,
    arc: Arc,
    operation: EntityWriteOperation,
    options: WriteOptions = {}
  ): Promise<void> {
    await this.commitWrite(
      graphId,
      {
        type: 'arc',
        id: arc.id,
        data: arcToVersionData(arc),
        before: options.before && arcToVersionData(options.before as Arc),
      },
      operation,
      options
    );
  }

  /** Record a created or updated causal relationship against one named graph. */
  async recordRelationship(
    graphId: string,
    relationship: StoredCausalRelationship,
    operation: EntityWriteOperation,
    options: WriteOptions = {}
  ): Promise<void> {
    await this.commitWrite(
      graphId,
      {
        type: 'relationship',
        id: relationship.id,
        data: relationshipToVersionData(relationship),
        before: options.before && relationshipToVersionData(options.before as StoredCausalRelationship),
      },
      operation,
      options
    );
  }

  /**
   * Store a pressure in the graph. The version store is the only one that
   * holds pressures, so a commit that fails has changed nothing.
   */
  async recordPressure(graphId: string, id: string, data: Record<string, unknown>, summary?: string): Promise<void> {
    await this.commit(
      graphId,
      { added: [{ type: 'pressure', id, data }], modified: [], deleted: [] },
      'create',
      summary ?? describeEntityWrite('create', 'pressure', { data }),
      { undoneOnFailure: true }
    );
  }

  /**
   * Announce a write whose version could not be made and whose undo failed:
   * it is in the live store, unversioned. ("Added event “X” (not versioned)".)
   */
  announceNotVersioned(
    graphId: string,
    operation: EntityWriteOperation,
    type: EntityType,
    id: string,
    data?: Record<string, unknown>
  ): void {
    const changes: EntityChanges = { added: [], modified: [], deleted: [] };
    (operation === 'create' ? changes.added : changes.modified).push({ type, id, data: data ?? {} });
    this.announce(graphId, changes, operation, `${describeEntityWrite(operation, type, { data })} (not versioned)`);
  }

  /**
   * Record the deletion of an entity against one named graph.
   *
   * A live-store delete cascades: `LocalGraphStore.executeDelete` implements
   * every node delete as a DETACH DELETE, removing each relationship incident to
   * the deleted node. The version store has no such cascade, so deleting an event
   * must also record the deletion of every relationship that references it.
   * Without that, checkout() and ExportService keep a relationship pointing at a
   * deleted event — exactly the ORPHAN_REFERENCE state ImportService rejects.
   * The incident ids are read from the version store itself, because that is the
   * state being repaired, and the whole set is committed atomically.
   *
   * No analogue is needed for arcs or relationships through the API: no route
   * creates a relationship incident to an arc, the live `Arc` model has no
   * `parent_arc_id` to cascade, and a relationship delete is a leaf.
   */
  async recordDeletion(graphId: string, type: EntityType, id: string): Promise<void> {
    await (
      await this.planDeletion(graphId, type, id)
    )();
  }

  /**
   * Read all that `recordDeletion` needs, and return what records it. A route
   * plans before it deletes from the live store: a head that cannot be read
   * then refuses the delete, instead of leaving the two stores apart.
   *
   * `liveLinks` names the event's links in the live store. It is asked only
   * when a link of the head cannot be read, to tell whether that one goes too.
   */
  async planDeletion(
    graphId: string,
    type: EntityType,
    id: string,
    { liveLinks }: { liveLinks?: () => Promise<string[]> } = {}
  ): Promise<() => Promise<void>> {
    const deleted: EntityChanges['deleted'] = [{ type, id }];

    if (type === 'event') {
      const { ids, unreadable } = await this.incidentRelationshipIds(graphId, id);
      const live = new Set(unreadable.length > 0 ? await liveLinks?.() : []);
      for (const relationshipId of [...ids, ...unreadable.filter((link) => live.has(link))]) {
        deleted.push({ type: 'relationship', id: relationshipId });
      }
    }

    const previous = (await this.headEntities(graphId, type, [id]))[id];
    const context: EntityWriteContext = { previous, cascadedLinks: deleted.length - 1 };
    if (type === 'relationship' && previous) {
      Object.assign(context, await this.linkEnds(graphId, previous));
    }

    const changes: EntityChanges = { added: [], modified: [], deleted };
    // A pressure that rests on a deleted event lets go of it (#81).
    if (type === 'event' || type === 'arc') this.releasePressures(changes, await this.headPressures(graphId));

    // Nothing but the version holds a pressure: a commit that fails removed none.
    const options = { undoneOnFailure: type === 'pressure' };
    return () => this.commit(graphId, changes, 'delete', describeEntityWrite('delete', type, context), options);
  }

  /**
   * Several deletions as one version (a branch leaving out what came after its
   * divergence). The caller names every link that goes with a deleted event.
   */
  async recordDeletions(
    graphId: string,
    deleted: EntityChanges['deleted'],
    description: string,
    /** Events kept, but changed by the same step (let go of a deleted arc). */
    released: Event[] = []
  ): Promise<void> {
    if (deleted.length === 0) return;
    const changes: EntityChanges = { added: [], modified: [], deleted: [...deleted] };
    const head = await this.requireHeadEntities(
      graphId,
      'event',
      released.map((event) => event.id)
    );
    for (const event of released) {
      const data = overlay('event', head[event.id], eventToVersionData(event));
      changes.modified.push({ type: 'event', id: event.id, data });
    }
    this.releasePressures(changes, await this.headPressures(graphId));
    await this.commit(graphId, changes, 'delete', description);
  }

  /**
   * A pressure that names a deleted arc or event lets go of it: the importer
   * refuses a pressure whose `affected_arc_ids` names an arc, or whose
   * `evidence_event_ids` names an event, that is not there (#81), so the
   * graph's own export would no longer import.
   */
  private releasePressures(changes: EntityChanges, pressures: Record<string, Record<string, unknown>>): void {
    const goneArcs = new Set(changes.deleted.filter((entity) => entity.type === 'arc').map((entity) => entity.id));
    const goneEvents = new Set(changes.deleted.filter((entity) => entity.type === 'event').map((entity) => entity.id));
    if (goneArcs.size === 0 && goneEvents.size === 0) return;
    const names = (value: unknown, gone: Set<string>): value is unknown[] =>
      Array.isArray(value) && value.some((id) => gone.has(String(id)));
    // A pressure the same batch writes is released as written, in its own
    // entry, not from the head's older copy in a second one.
    const written = new Map(
      [...changes.added, ...changes.modified]
        .filter((entry) => entry.type === 'pressure')
        .map((entry) => [entry.id, entry] as const)
    );
    for (const id of new Set([...Object.keys(pressures), ...written.keys()])) {
      const entry = written.get(id);
      const pressure = entry ? entry.data : pressures[id]!;
      const arcs = pressure.affected_arc_ids;
      const events = pressure.evidence_event_ids;
      const releasesArc = names(arcs, goneArcs);
      const releasesEvent = names(events, goneEvents);
      if (!releasesArc && !releasesEvent) continue;
      const data = { ...pressure };
      if (releasesArc) data.affected_arc_ids = arcs.filter((arcId) => !goneArcs.has(String(arcId)));
      if (releasesEvent) data.evidence_event_ids = events.filter((eventId) => !goneEvents.has(String(eventId)));
      if (entry) entry.data = data;
      else changes.modified.push({ type: 'pressure', id, data });
    }
  }

  /** Refuse, before a live delete, a graph whose head cannot be read: nothing could be recorded in it. */
  async requireHead(graphId: string): Promise<void> {
    await this.graphRepository.getHeadIds?.(graphId, 'relationship');
  }

  /**
   * Every pressure at the head that can be read, for `releasePressures`. One
   * whose file is damaged stays in the tree as it is: it must not keep every
   * event and arc from being deleted.
   */
  private async headPressures(graphId: string): Promise<Record<string, Record<string, unknown>>> {
    const ids = await this.graphRepository.getHeadIds?.(graphId, 'pressure');
    return (await this.graphRepository.getHeadEntities?.(graphId, 'pressure', ids ?? [])) ?? {};
  }

  /** The graph's world calendars, for the dates a message names; none when it has none or cannot be read. */
  async calendarOf(graphId: string): Promise<WorldCalendarSet | undefined> {
    try {
      return storedCalendarSet((await this.graphRepository.findById(graphId))?.calendar) ?? undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Some arcs as the head holds them, by id; an arc the head lacks is absent.
   * Reads only those arcs, never the whole head. Unless `strict`, it never
   * fails. With `lost`, the ids of the damaged ones are put there.
   */
  async headArcs(
    graphId: string,
    ids: string[],
    { strict = false, lost }: { strict?: boolean; lost?: string[] } = {}
  ): Promise<Record<string, Record<string, unknown>>> {
    return strict ? this.requireHeadEntities(graphId, 'arc', ids, lost) : this.headEntities(graphId, 'arc', ids, lost);
  }

  /** Whether the head names a record: one that the live store does not hold can still be deleted. */
  async headNames(graphId: string, type: EntityType, id: string): Promise<boolean> {
    return ((await this.graphRepository.getHeadIds?.(graphId, type)) ?? []).includes(id);
  }

  /**
   * A record of the head that the live store does not hold: as the head has
   * it, or, damaged, as the newest version that can be read has it (`{}` when
   * none has). Undefined when the head does not name it.
   */
  async headOnlyRecord(graphId: string, type: EntityType, id: string): Promise<Record<string, unknown> | undefined> {
    if (!(await this.headNames(graphId, type, id))) return undefined;
    return (
      (await this.headEntities(graphId, type, [id]))[id] ??
      (await this.graphRepository.findOlderRecords(graphId, type, [id])).get(id)?.older?.data ??
      {}
    );
  }

  /**
   * The link of a pair that only the head holds, for a deletion of it: the
   * live store does not hold a link one of whose events is gone, nor one whose
   * record was damaged when the store was last rebuilt. A damaged one is known
   * by its id, or by its events as an older version has them. `live` are the
   * links the live store holds, which are not meant.
   */
  async headOnlyLink(
    graphId: string,
    pair: LinkPair | undefined,
    linkId: string | undefined,
    live: ReadonlySet<string>
  ): Promise<string | undefined> {
    const unreadable: UnreadableRecord[] = [];
    const { relationships } = await this.graphRepository.checkoutSelected(
      graphId,
      { relationships: linkId === undefined ? 'all' : [linkId] },
      { unreadable }
    );
    const joins = (link: Record<string, unknown>): boolean =>
      !pair ||
      (link.cause_event_id === pair.cause_event_id &&
        link.effect_event_id === pair.effect_event_id &&
        // Named by its id, one with an end in another graph is meant too.
        (linkId !== undefined || !(endElsewhere(link, 'cause', graphId) || endElsewhere(link, 'effect', graphId))));
    const readable = Object.keys(relationships).find((id) => !live.has(id) && joins(relationships[id]!));
    if (readable !== undefined) return readable;
    const lost = unreadable.map(({ id }) => id).filter((id) => !live.has(id));
    if (lost.length === 0) return undefined;
    const records = await this.graphRepository.findOlderRecords(graphId, 'relationship', lost);
    return lost.find((id) => {
      const older = records.get(id)?.older?.data;
      return older ? joins(older) : id === linkId;
    });
  }

  /** Damaged arcs of the head as the newest version that can be read has each: where the live arc was, if it does not say. */
  async olderArcs(graphId: string, ids: string[]): Promise<Record<string, Record<string, unknown>>> {
    const records = await this.graphRepository.findOlderRecords(graphId, 'arc', ids);
    return Object.fromEntries([...records].flatMap(([id, { older }]) => (older ? [[id, older.data]] : [])));
  }

  /** Whether the head's record of an entity is damaged: an edit of it is then written though it changes nothing. */
  async isDamaged(graphId: string, type: EntityType, id: string): Promise<boolean> {
    const lost: string[] = [];
    await this.graphRepository.getHeadEntities?.(graphId, type, [id], { lost });
    return lost.length > 0;
  }

  /**
   * The head's data of the record an edit names, for `overlay`. A damaged one
   * would stay in the way of every branch, merge and rollback, so the edit
   * writes it anew: what the live store has of it is the live store's, and the
   * fields it does not have (`HISTORY_ONLY`, an arc's parent) are those of the
   * newest version whose record can be read. When that, or the live entity
   * alone, put together as it was `before` the edit has the hash of the lost
   * object, nothing is lost; otherwise that cannot be known, and is said. An
   * arc whose parent neither tells is not edited unless the edit names it.
   */
  private async editedHead(
    graphId: string,
    type: EntityType,
    id: string,
    projection: Record<string, unknown>,
    before?: Record<string, unknown>
  ): Promise<{ previous?: Record<string, unknown>; damage?: PastDamage }> {
    const lost: string[] = [];
    const previous = (await this.requireHeadEntities(graphId, type, [id], lost))[id];
    if (lost.length === 0) return { previous };
    // Stored after they are laid over each other, as a write is: a field the live entity has no value for goes.
    const was = before && asStored(before);
    const over = (older?: Record<string, unknown>) =>
      older && before ? asStored(overlay(type, older, before)) : (was ?? older);
    /** The lost record, when the live entity laid over an older state of it, or that entity alone, has its hash. */
    const whole = (hash: string | undefined, older?: Record<string, unknown>): Record<string, unknown> | undefined => {
      for (const data of [over(older), was]) {
        if (!data) continue;
        // The live store gives an entity without metadata an empty one.
        const { metadata, ...bare } = data;
        const spellings = isEmptyObject(metadata) ? [data, bare, { ...data, metadata: null }] : [data];
        const same = spellings.find((spelling) => hashOfRecord(type, spelling) === hash);
        if (same) return same;
      }
      return undefined;
    };
    const matches = (data: Record<string, unknown>, hash: string) => whole(hash, data) !== undefined;
    const record = (await this.graphRepository.findOlderRecords(graphId, type, [id], matches)).get(id);
    const older = record?.older;
    this.logger.warn(`An edit meets the damaged record of ${type} ${id}, to write it anew`, { graphId });
    const together = over(older?.data);
    const same = whole(record?.hash, older?.data);
    if (same) return { previous: same, damage: { said: PAST_DAMAGE } };

    const olderPlace =
      type === 'arc' && !saysParent(projection) && older && older.data.level === (was ?? projection).level
        ? older.data.parent_arc_id
        : undefined;
    const placed = typeof olderPlace === 'string' && olderPlace !== '';
    if (type === 'arc' && !saysParent(projection) && !placed) {
      throw new UnreadableRecordsError(graphId, [{ type, id }], {
        wayOut: 'Which arc it is in is not known without it: name its parent in the edit, or delete it.',
      });
    }
    const only = `${HISTORY_ONLY[type]}${placed ? ', and the arc it is in' : ''}`;
    const name = await this.recordName(graphId, type, id, was ?? projection);
    const what = `The version history's record of ${name} was damaged, and this edit wrote it anew.`;
    return {
      previous: together,
      damage: older
        ? {
            said: `${PAST_DAMAGE}: ${only}, if recorded, is as in version ${older.version}`,
            warning: `${what} What only the history holds of it (${only}) was taken from version ${older.version}, the newest one whose record of it can be read. A later change of that, if there was one, is lost.`,
          }
        : {
            said: `${PAST_DAMAGE}: ${only}, if recorded, is lost`,
            warning: `${what} No older version has a record of it that can be read, so what only the history held of it (${only}), if anything, is lost.`,
          },
    };
  }

  /**
   * Record an arc hierarchy edit as one version: the arcs written, the arcs
   * deleted, the events a deleted arc let go of. Reads from the head only the
   * entities it names (not the whole head, as a batch does), so a run of
   * single edits costs what the single arc write costs. A head read that
   * fails fails the version, as for any edit (`commitWrite`).
   */
  async recordArcEdit(graphId: string, edit: ArcEdit, options: WriteOptions = {}): Promise<void> {
    const changes: EntityChanges = { added: [], modified: [], deleted: [] };
    let { summary } = edit;
    let warning: string | undefined;
    try {
      const headArcs = await this.requireHeadEntities(
        graphId,
        'arc',
        edit.updated.map((arc) => arc.id).filter((id) => id !== edit.named?.id)
      );
      const named = edit.updated.find((arc) => arc.id === edit.named?.id);
      const { previous, damage } =
        named && edit.named
          ? await this.editedHead(graphId, 'arc', named.id, arcToVersionData(named), arcToVersionData(edit.named))
          : {};
      if (named && previous) headArcs[named.id] = previous;
      if (damage) summary += damage.said;
      warning = damage?.warning;
      const anew = damage && named;
      const headEvents = await this.requireHeadEntities(
        graphId,
        'event',
        (edit.events ?? []).map((event) => event.id)
      );
      for (const arc of edit.updated) {
        const head = headArcs[arc.id];
        const data = overlay('arc', head, arcToVersionData(arc));
        decideParent(data, edit.parents?.get(arc.id));
        if (!head) changes.added.push({ type: 'arc', id: arc.id, data });
        else if (arc === anew || !sameData(head, data)) changes.modified.push({ type: 'arc', id: arc.id, data });
      }
      for (const event of edit.events ?? []) {
        const head = headEvents[event.id];
        const data = overlay('event', head, eventToVersionData(event));
        if (!head) changes.added.push({ type: 'event', id: event.id, data });
        else if (!sameData(head, data)) changes.modified.push({ type: 'event', id: event.id, data });
      }
      for (const id of edit.deleted) changes.deleted.push({ type: 'arc', id });
      if (edit.deleted.length > 0) this.releasePressures(changes, await this.headPressures(graphId));
    } catch (error) {
      this.logger.error(`Could not read the head to version an arc edit in graph ${graphId}`, error);
      if (!options.undoneOnFailure)
        this.announceNotVersioned(graphId, 'update', 'arc', edit.updated[0]?.id ?? edit.deleted[0] ?? '', {});
      throw error;
    }
    if (changes.added.length + changes.modified.length + changes.deleted.length === 0) return;
    const operation: EntityWriteOperation | 'delete' =
      changes.deleted.length > 0
        ? 'delete'
        : changes.added.length > 0 && changes.modified.length === 0
          ? 'create'
          : 'update';
    await this.commit(graphId, changes, operation, summary, options);
    if (warning) options.warnings?.push(warning);
  }

  /**
   * Record what a batch left in the live store as one version, and announce it.
   *
   * A batch (`/api/batch/*`) runs many writes, some of which a failure or an
   * atomic rollback may undo again, so the version is taken from what the
   * live store holds once the batch is done rather than from the steps it
   * tried: `state` is each touched entity as the store now holds it (`null`
   * when it is gone), and each touched link pair with the links now between
   * it. Against the head that becomes added, modified and deleted entities;
   * a deleted event also deletes the head's links to it, as the live store's
   * DETACH DELETE did. Nothing is committed when nothing differs.
   *
   * `steps` are the writes that took effect, for the live feed: one
   * announcement per kind of change ("Added 2 events in a batch"), the same
   * the batch routes made before they were versioned, and never a second one.
   *
   * Each entity is written as the live model's projection laid over the
   * head's data (`overlay`), so fields only the version store keeps survive,
   * and only when that differs from the head, in any key order: an entity the
   * batch touched and did not change is not rewritten.
   *
   * Failure policy as for a single write (see `commit`): any failure, reading
   * the head as much as committing, is announced as not versioned
   * (`announceIfNotVersioned`, unless the caller undoes the batch) and
   * propagated.
   *
   * `reconcilePairs`: read every head link and make each touched pair's head
   * links equal its `live` links (a head link the store does not hold is
   * deleted), for a caller that reports pairs rather than writes: the link-id
   * migration, which passes `live: []` to drop stale head links. Without it a
   * batch that does not delete an event or a link costs what it wrote.
   */
  async recordBatch(
    graphId: string,
    state: BatchLiveState,
    steps: BatchStep[],
    {
      announceIfNotVersioned = true,
      summary,
      userId,
      reconcilePairs = false,
    }: { announceIfNotVersioned?: boolean; summary?: string; userId?: string; reconcilePairs?: boolean } = {}
  ): Promise<void> {
    try {
      await this.commitBatch(graphId, state, summary, userId, reconcilePairs);
    } catch (error) {
      this.logger.error(`Failed to version a batch in graph ${graphId}`, error);
      // The live store holds the batch, and it is what the app reads.
      if (announceIfNotVersioned) this.announceBatch(graphId, steps, { notVersioned: true });
      throw error;
    }
    this.announceBatch(graphId, steps);
  }

  /** The difference a batch made from the head, committed as one version (nothing when it made none). */
  private async commitBatch(
    graphId: string,
    state: BatchLiveState,
    describeAs?: string,
    userId?: string,
    reconcilePairs = false
  ): Promise<void> {
    // Strict only where leaving an unreadable object out would lose data:
    //   - an event or arc the batch edited (it would read as one the head never
    //     had, and be versioned as the bare projection);
    //   - a link the store now holds between a pair the batch touched, for the
    //     same reason;
    //   - every link, when the batch deleted an event or a link: the scans
    //     below must find each head link that went with it, or leave an orphan.
    // A delete needs only the tree entry (`lost` below), and anything else stays
    // lenient: one lost object elsewhere must not fail every batch on the graph.
    const liveLinks = new Set((state.links ?? []).flatMap((pair) => pair.live.map((link) => link.id)));
    const crossGraphLinks = state.crossGraphLinks ?? new Map<string, Record<string, unknown>>();
    const mustResolve = (type: EntityType, id: string): boolean =>
      type === 'event'
        ? state.events?.get(id) != null
        : type === 'arc'
          ? state.arcs?.get(id) != null
          : type === 'relationship'
            ? (state.deletesLinks === true && !state.headOnlyLinks?.has(id)) || liveLinks.has(id)
            : false;
    const unreadable: UnreadableRecord[] = [];
    // Only what the batch can touch is read from the head, so the cost follows
    // the batch and not the graph: the entities it names, and the links it
    // writes by id; every link only when it deletes an event or a link (the
    // scans below look for the head's links by their two events, so a batch
    // that deletes an event or a link still reads every link in the graph);
    // every pressure when it deletes an arc or an event (`releasePressures`).
    const deletesEvent = [...(state.events ?? [])].some(([, event]) => !event);
    const deletesArc = [...(state.arcs ?? [])].some(([, arc]) => !arc);
    // Known consequence: a head link the live store does not hold can outlive a
    // create-only batch. It is left by a failed version commit after a live
    // delete, or by a cross-graph link the sync cannot rebuild. Such a batch
    // keeps it; only a delete on that pair or event, or a `reconcilePairs`
    // batch, removes it.
    const readsAllLinks = state.deletesLinks === true || deletesEvent || reconcilePairs;
    const selection: TreeSelection = {
      events: [...(state.events?.keys() ?? [])],
      arcs: [...(state.arcs?.keys() ?? [])],
      relationships: readsAllLinks ? 'all' : [...liveLinks, ...crossGraphLinks.keys()],
      pressures: deletesArc || deletesEvent ? 'all' : [...(state.pressures?.keys() ?? [])],
    };
    const options = { strict: mustResolve, unreadable };
    const head = await withWayOut(
      this.graphRepository.checkoutSelected
        ? this.graphRepository.checkoutSelected(graphId, selection, options)
        : this.graphRepository.checkout(graphId, undefined, options)
    );
    // In the tree, though its object could not be read.
    const lost = new Set(unreadable.map((entry) => `${entry.type}:${entry.id}`));
    const inHead = (type: EntityType, entities: Record<string, unknown>, id: string): boolean =>
      entities[id] !== undefined || lost.has(`${type}:${id}`);
    const changes: EntityChanges = { added: [], modified: [], deleted: [] };
    const deleted = new Set<string>();
    const remove = (type: EntityType, id: string): void => {
      if (deleted.has(`${type}:${id}`)) return;
      deleted.add(`${type}:${id}`);
      changes.deleted.push({ type, id });
    };
    const write = (
      type: EntityType,
      id: string,
      projection: Record<string, unknown>,
      current: Record<string, unknown> | undefined,
      whole = false
    ): void => {
      const data = {
        ...(whole ? projection : overlay(type, current, projection)),
        ...state.versionOnly?.get(`${type}:${id}`),
      };
      if (type === 'arc') decideParent(data, state.parents?.get(id));
      if (!current) changes.added.push({ type, id, data });
      else if (!sameData(current, data)) changes.modified.push({ type, id, data });
    };
    const liveLinkIds = new Set<string>();

    for (const [id, event] of state.events ?? []) {
      if (event) write('event', id, eventToVersionData(event), head.events[id]);
      else if (inHead('event', head.events, id)) remove('event', id);
    }
    for (const [id, arc] of state.arcs ?? []) {
      if (arc) write('arc', id, arcToVersionData(arc), head.arcs[id]);
      else if (inHead('arc', head.arcs, id)) remove('arc', id);
    }
    // The head's links by their two events, read once: a scan of every head link
    // per pair made a batch of N pairs cost N times the size of the graph.
    const headLinksByPair = new Map<string, string[]>();
    if (readsAllLinks && (state.links ?? []).length > 0) {
      for (const [id, link] of Object.entries(head.relationships)) {
        // A link to another graph's event is not on this graph's pair of the
        // same ids (the live store never holds it, so it would always read as gone).
        if (endElsewhere(link, 'cause', graphId) || endElsewhere(link, 'effect', graphId)) continue;
        const key = `${link.cause_event_id}\u0000${link.effect_event_id}`;
        const ids = headLinksByPair.get(key);
        if (ids) ids.push(id);
        else headLinksByPair.set(key, [id]);
      }
    }
    // Every link the batch leaves, before any is taken for gone: a head link
    // that moved to another pair (an import writing over it) is still on its
    // old pair in the head, and must not be deleted there.
    for (const id of crossGraphLinks.keys()) liveLinkIds.add(id);
    for (const pair of state.links ?? []) for (const link of pair.live) liveLinkIds.add(link.id);
    for (const [id, link] of crossGraphLinks) write('relationship', id, { ...link, id }, head.relationships[id], true);
    for (const pair of state.links ?? []) {
      for (const link of pair.live) {
        write(
          'relationship',
          link.id,
          relationshipToVersionData(link),
          head.relationships[link.id],
          state.replacedLinks?.has(link.id) === true
        );
      }
      for (const id of headLinksByPair.get(`${pair.cause_event_id}\u0000${pair.effect_event_id}`) ?? []) {
        if (!liveLinkIds.has(id)) remove('relationship', id);
      }
    }
    for (const id of state.headOnlyLinks ?? [])
      if (!liveLinkIds.has(id) && inHead('relationship', head.relationships, id)) remove('relationship', id);
    for (const [id, pressure] of state.pressures ?? []) write('pressure', id, pressure, head.pressures[id]);
    // The live store detached every link of a deleted event.
    const goneEvents = new Set(changes.deleted.filter((entity) => entity.type === 'event').map((entity) => entity.id));
    const unknownLinks = unreadable.filter(({ type, id }) => type === 'relationship' && !deleted.has(`${type}:${id}`));
    if (goneEvents.size > 0 && unknownLinks.length > 0) {
      // `deletesLinks` makes every link strict; a caller that deleted an event
      // without saying so cannot be versioned without knowing its links.
      throw new UnreadableRecordsError(graphId, unknownLinks, { wayOut: wayPastDamage(unknownLinks) });
    }
    for (const [id, link] of Object.entries(head.relationships)) {
      if (liveLinkIds.has(id)) continue;
      // Only an end in this graph went with its event: another graph's event of the same id is still there.
      const goes = (end: 'cause' | 'effect'): boolean =>
        !endElsewhere(link, end, graphId) &&
        goneEvents.has(String(link[end === 'cause' ? 'cause_event_id' : 'effect_event_id']));
      if (goes('cause') || goes('effect')) remove('relationship', id);
    }

    this.releasePressures(changes, head.pressures);

    const summary = describeAs ?? `${describeChanges(changes)} in a batch`;
    const operation: EntityWriteOperation | 'delete' =
      changes.modified.length === 0 && changes.deleted.length === 0
        ? 'create'
        : changes.added.length === 0 && changes.modified.length === 0
          ? 'delete'
          : 'update';

    const empty = changes.added.length + changes.modified.length + changes.deleted.length === 0;
    if (!empty)
      await this.committed(
        graphId,
        await this.graphRepository.commitChanges(graphId, changes, operation, summary, userId)
      );
  }

  /**
   * A batch's writes on the live feed, once per kind of change ("Added 2
   * events in a batch", with " (not versioned)" when `notVersioned`). Never
   * fails the batch.
   */
  announceBatch(graphId: string, steps: BatchStep[], { notVersioned = false }: { notVersioned?: boolean } = {}): void {
    if (!this.changeFeed) return;
    const suffix = notVersioned ? ' (not versioned)' : '';
    const groups = new Map<string, ChangedEntity[]>();
    for (const step of steps) {
      const key = `${step.operation}:${step.type}`;
      groups.set(key, [...(groups.get(key) ?? []), { type: step.type, id: step.id }]);
    }
    for (const [key, entities] of groups) {
      const operation = key.split(':')[0] as EntityWriteOperation | 'delete';
      try {
        this.changeFeed.publish(graphId, {
          kind: 'entities',
          operation,
          entities,
          summary: `${VERB[operation]} ${count(entities.length, NOUN[entities[0].type])} in a batch${suffix}`,
        });
      } catch (error) {
        this.logger.warn('Could not announce a batch to the live feed', {
          graphId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /**
   * Ids of the version-store relationships referencing `eventId` as either cause
   * or effect. This is the version-store mirror of the live store's relationship
   * cascade on node deletion.
   */
  private async incidentRelationshipIds(
    graphId: string,
    eventId: string
  ): Promise<{ ids: string[]; unreadable: string[] }> {
    const unreadable: UnreadableRecord[] = [];
    // Only the links: an event delete reads every link, but not every event (#46).
    const data = this.graphRepository.checkoutSelected
      ? await this.graphRepository.checkoutSelected(graphId, { relationships: 'all' }, { unreadable })
      : await this.graphRepository.checkout(graphId, undefined, { unreadable });
    // An end in another graph names that graph's event, not this one.
    const ids = Object.entries(data.relationships)
      .filter(
        ([, rel]) =>
          (rel.cause_event_id === eventId && !endElsewhere(rel, 'cause', graphId)) ||
          (rel.effect_event_id === eventId && !endElsewhere(rel, 'effect', graphId))
      )
      .map(([id]) => id);
    return { ids, unreadable: unreadable.flatMap((entry) => (entry.type === 'relationship' ? [entry.id] : [])) };
  }

  /** Build the EntityChanges for a create/update and commit via the shared path. */
  private async commitWrite(
    graphId: string,
    write: VersionEntityWrite,
    operation: EntityWriteOperation,
    options: WriteOptions = {}
  ): Promise<void> {
    // `data` is always set for create/update by the typed wrappers above.
    const projection = write.data ?? {};
    // An edit keeps what only the version store holds of the entity (its arc
    // parent, its source), so the head is read for it, and a read that fails
    // fails the version: versioning the bare projection would drop those
    // fields and look like an ordinary edit. Only a damaged record, which no
    // later read gets either, is written past, and the version says so.
    let previous: Record<string, unknown> | undefined;
    let damage: PastDamage | undefined;
    if (operation === 'update') {
      try {
        ({ previous, damage } = await this.editedHead(graphId, write.type, write.id, projection, write.before));
      } catch (error) {
        this.logger.error(`Could not read the head to version an edit in graph ${graphId}`, error);
        if (!options.undoneOnFailure) {
          this.announceNotVersioned(graphId, operation, write.type, write.id, projection);
        }
        throw error;
      }
    }
    const entity = { type: write.type, id: write.id, data: overlay(write.type, previous, projection) };
    const changes: EntityChanges = {
      added: operation === 'create' ? [entity] : [],
      modified: operation === 'update' ? [entity] : [],
      deleted: [],
    };

    const context: EntityWriteContext = { data: entity.data };
    if (operation === 'update') {
      context.previous = previous;
      if (write.type === 'event')
        context.calendar = (await this.graphRepository.findById(graphId).catch(() => null))?.calendar;
    }
    if (write.type === 'relationship') {
      Object.assign(context, await this.linkEnds(graphId, entity.data));
    }

    const description = describeEntityWrite(operation, write.type, context) + (damage?.said ?? '');
    await this.commit(graphId, changes, operation, description, options);
    if (damage?.warning) options.warnings?.push(damage.warning);
  }

  /** A record in words, for whoever edited it: a link by the events it joins, and by its id only when they have no names. */
  private async recordName(
    graphId: string,
    type: EntityType,
    id: string,
    data: Record<string, unknown>
  ): Promise<string> {
    if (type !== 'relationship') return `${NOUN[type]} ${entityName(type, data) ?? id}`;
    const ends = await this.linkEnds(graphId, data);
    const [cause, effect] = [entityName('event', ends.cause), entityName('event', ends.effect)];
    return cause && effect ? `the link ${cause} → ${effect}` : `link ${id}`;
  }

  /** A link's cause and effect events, as the head holds them. */
  private async linkEnds(
    graphId: string,
    relationship: Record<string, unknown>
  ): Promise<Pick<EntityWriteContext, 'cause' | 'effect'>> {
    const causeId = relationship.cause_event_id;
    const effectId = relationship.effect_event_id;
    if (typeof causeId !== 'string' || typeof effectId !== 'string') return {};
    const events = await this.headEntities(graphId, 'event', [causeId, effectId]);
    return { cause: events[causeId], effect: events[effectId] };
  }

  /**
   * Entities at the graph's head, for data that is written: a read that fails,
   * or an entity the tree names whose object is missing, throws. With `lost`,
   * the ids of the damaged ones are put there instead.
   */
  private async requireHeadEntities(
    graphId: string,
    type: EntityType,
    ids: string[],
    lost?: string[]
  ): Promise<Record<string, Record<string, unknown>>> {
    if (!this.graphRepository.getHeadEntities) return {};
    const options = { strict: true, ...(lost ? { lost } : {}) };
    return (await withWayOut(this.graphRepository.getHeadEntities(graphId, type, ids, options))) ?? {};
  }

  /**
   * Entities at the graph's head, for the summary only. A failed read must not
   * fail the write it describes, so it yields nothing and the summary falls
   * back to naming the kind of entity.
   */
  private async headEntities(
    graphId: string,
    type: EntityType,
    ids: string[],
    lost?: string[]
  ): Promise<Record<string, Record<string, unknown>>> {
    try {
      const read = lost
        ? this.graphRepository.getHeadEntities?.(graphId, type, ids, { lost })
        : this.graphRepository.getHeadEntities?.(graphId, type, ids);
      return (await read) ?? {};
    } catch (error) {
      this.logger.warn(`Could not read ${type} names for a version summary in graph ${graphId}`, {
        error: error instanceof Error ? error.message : String(error),
      });
      return {};
    }
  }

  /**
   * The single shared commit path for this service.
   *
   * Graph resolution policy: the target graph is a required argument. The service
   * deliberately does not resolve the active graph itself — the caller's graph
   * context (resolved by `resolveGraphContext` middleware and carried on
   * `req.graphId`) is the only correct target for a write, and the active-graph
   * pointer can name a different graph entirely. There is no fallback: a write
   * for graph B versions into graph B even while graph A is active.
   *
   * Failure policy: a version-commit failure is propagated, never swallowed. The
   * live store has already been mutated by the caller, so propagating leaves the
   * API returning an error for a write that did land; that partial failure is
   * deliberate and visible. Silently continuing would recreate the exact defect
   * this service exists to fix (live data that the version store and export never
   * see) and would hide it behind a 2xx response. Callers must treat the surfaced
   * error as "the write is not versioned" and reconcile, e.g. by retrying through
   * the import path.
   *
   * This is the bridge's only call into `GraphRepository.commitChanges`, but it is
   * not the only caller in the codebase: `ImportService.commitImport`,
   * `GraphService.mergeGraph` and the public `GraphService.commitChanges` wrapper
   * also call it. The original commit message's claim that this was "the only
   * caller of commitChanges outside the import and merge paths" was wrong — the
   * wrapper is a fourth caller.
   */
  private async commit(
    graphId: string,
    changes: EntityChanges,
    operation: EntityWriteOperation | 'delete',
    description: string,
    options: WriteOptions = {}
  ): Promise<void> {
    try {
      await this.committed(graphId, await this.graphRepository.commitChanges(graphId, changes, operation, description));
    } catch (error) {
      this.logger.error(`Failed to commit ${description} to graph ${graphId}`, error);
      // The live store changed before this was asked, and it is what the app
      // reads, so a watcher is told even though the version was not made --
      // unless the caller undoes the write, when there is nothing to see.
      if (!options.undoneOnFailure) this.announce(graphId, changes, operation, `${description} (not versioned)`);
      throw error;
    }
    this.announce(graphId, changes, operation, description);
  }

  /** Pass a committed version to `onCommitted`. Never fails the write: the version is recorded. */
  private async committed(graphId: string, version: VersionRef | undefined): Promise<void> {
    if (!this.onCommitted || !version) return;
    try {
      await this.onCommitted(graphId, version);
    } catch (error) {
      this.logger.warn('Could not note a committed version in the live store', {
        graphId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Tell the live change feed which entities a write touched. */
  private announce(
    graphId: string,
    changes: EntityChanges,
    operation: EntityWriteOperation | 'delete',
    summary: string
  ): void {
    if (!this.changeFeed) return;
    const touched =
      operation === 'create'
        ? changes.added
        : operation === 'update'
          ? changes.modified
          : // An arc's delete also moves its children and unassigns its events.
            [...changes.deleted, ...changes.modified];
    const entities: ChangedEntity[] = touched.map((entity) => ({ type: entity.type, id: entity.id }));
    if (entities.length === 0) return;
    try {
      this.changeFeed.publish(graphId, { kind: 'entities', operation, entities, summary });
    } catch (error) {
      this.logger.warn('Could not announce a change to the live feed', {
        graphId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
