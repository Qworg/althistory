import { rethrowCancellation } from '@/utils/requestBudget';
import { type AxisTime, axisOf, compareInstants, instantOfAxisTime } from '@althistory/calendar';
import { Session, Integer } from 'neo4j-driver';
import { Event, CreateEventRequest, UpdateEventRequest, TimeRange } from '../models/Event';
import { readInstantValue, runTemporal } from '../utils/temporal';
import { ValidationError, buildModel } from '../utils/errors';
import { DatabaseManager, LocalDatabaseManager, LocalSession } from '../utils/database';
import { DuplicateNodeIdError } from '../utils/LocalGraphStore';
import {
  graphPatternMap,
  graphIndexSeek,
  graphPatternProperty,
  GraphScopedRepositoryOptions,
  idTakenBy,
  idTakenMessage,
} from './graphScope';

type AnySession = Session | LocalSession;

/**
 * A value read from a driver record, before the caller narrows it to the
 * shape that column is known to hold.
 */
type StoredValue = unknown;

/**
 * The read surface both record classes share.
 *
 * `Session.run` and `LocalSession.run` return different record classes, and both
 * declare `get` as an overload set. Calling `get` on the union therefore only
 * resolves the positional overload, so every read goes through this interface
 * instead: the lookup stays string-keyed and the value arrives as `unknown` and
 * is validated once, here, rather than at each use site.
 */
interface QueryRecord {
  get(key: string): StoredValue;
  has(key: string): boolean;
}

/** Result set whose records expose {@link QueryRecord}. */
interface QueryResultLike {
  records: readonly QueryRecord[];
}

/** A node as projected by `RETURN e`. */
interface GraphNode {
  properties: Record<string, unknown>;
}

/** A Cypher integer column (`count(...)`); LocalGraphStore returns plain numbers. */
interface IntegerLike {
  toNumber(): number;
}

function isIntegerLike(value: unknown): value is IntegerLike {
  return typeof value === 'object' && value !== null && 'toNumber' in value && typeof value.toNumber === 'function';
}

function isPropertyBag(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isGraphNode(value: unknown): value is GraphNode {
  return isPropertyBag(value) && 'properties' in value && isPropertyBag(value.properties);
}

/** Reads a named column from a record. */
function readField(record: QueryRecord, key: string): StoredValue {
  return record.has(key) ? record.get(key) : undefined;
}

/** Reads a named column from the first record of a result set. */
function readFirstField(result: QueryResultLike, key: string): StoredValue {
  const record = result.records[0];
  return record === undefined ? undefined : readField(record, key);
}

/**
 * Reads a numeric column. Cypher returns `count(...)` as an `Integer`, while
 * LocalGraphStore stores the JS number it was given, so both encodings occur.
 */
function readNumber(value: unknown, field: string): number {
  if (typeof value === 'number') {
    return value;
  }
  if (isIntegerLike(value)) {
    return value.toNumber();
  }
  throw new TypeError(`Record property "${field}" must be a number`);
}

/**
 * Reads a count column, defaulting to 0 when the result set is empty.
 */
function readCount(result: QueryResultLike, key: string): number {
  const value = readFirstField(result, key);
  if (value === undefined || value === null) {
    return 0;
  }
  return readNumber(value, key);
}

/**
 * Reads a required string column.
 */
function readString(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new TypeError(`Record property "${field}" must be a string`);
  }
  return value;
}

/**
 * Reads an optional string column. A missing or non-string value becomes
 * `undefined`, which the model then handles exactly as a missing column.
 */
function readOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * Reads the metadata property bag. Falsy metadata becomes an empty object; a
 * truthy non-object is rejected rather than silently coerced.
 */
function readMetadata(value: unknown, field: string): Record<string, unknown> {
  if (!value) {
    return {};
  }
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (isPropertyBag(parsed)) {
        return parsed;
      }
    } catch {
      // Fall through to TypeError below
    }
  }
  if (!isPropertyBag(value)) {
    throw new TypeError(`Record property "${field}" must be an object`);
  }
  return value;
}

/**
 * Reads a temporal column. The driver projects `datetime(...)` as a DateTime
 * object and LocalGraphStore keeps the ISO string it was handed; `String(value)`
 * performs the same `toString()` conversion the previous implementation used for
 * both encodings.
 */
function readDate(value: unknown, field: string): Date {
  return readInstantValue(value, field);
}

/** The part of `CacheInvalidationService` an event write needs. */
interface EventCacheInvalidation {
  invalidateEventCacheById(eventId: string): Promise<void>;
}

function isEventCacheInvalidation(value: unknown): value is EventCacheInvalidation {
  return (
    typeof value === 'object' &&
    value !== null &&
    'invalidateEventCacheById' in value &&
    typeof value.invalidateEventCacheById === 'function'
  );
}

/**
 * The filters `GET /api/events` combines: each field given narrows the match,
 * and either time bound may be given alone (both inclusive). A list matches
 * an event that has any of its names; an empty list is no filter.
 */
export interface EventFilter {
  /** The event's actor is one of these. */
  actors?: readonly string[];
  /** The event's target is one of these. */
  targets?: readonly string[];
  /** The event's actor or its target is one of these: an actor's own events, whichever side it is on. */
  involving?: readonly string[];
  /** Text the description, the actor or the target holds, in any case. */
  text?: string;
  start?: Date;
  end?: Date;
}

/** One name of a graph's events, as {@link EventRepository.actorSummary} lists it. */
export interface ActorSummary {
  name: string;
  /** The events it is the actor or the target of (once for an event that names it twice). */
  events: number;
  asActor: number;
  asTarget: number;
  first: Date;
  last: Date;
}

/** One stretch of a history and how many events it holds: from `start` up to, not including, `end`. */
export interface EventPeriod {
  start: Date;
  end: Date;
  count: number;
}

/** How a filter's events lie in time, as {@link EventRepository.periodCounts} counts them. */
export interface EventPeriods {
  total: number;
  first: Date | null;
  last: Date | null;
  /** The periods that hold an event, in order; all of one length. */
  periods: EventPeriod[];
}

/** A stored event's exact place on the axis (the model refuses an event without a moment). */
const axisTimeOf = (date: Date): AxisTime => axisOf(date) ?? 0n;

/** The place of each of `count` events taken evenly from `total`, the first and the last among them. */
export function spreadPositions(total: number, count: number): number[] {
  if (total <= count) return Array.from({ length: total }, (_, i) => i);
  if (count === 1) return [0];
  return Array.from({ length: count }, (_, i) => Math.round((i * (total - 1)) / (count - 1)));
}

/**
 * Repository for Event operations using Neo4j or LocalGraphStore
 */
export class EventRepository {
  protected databaseManager: DatabaseManager | LocalDatabaseManager;

  /**
   * Graph every query of this repository is confined to in cloud mode.
   *
   * `undefined` means the process-wide, unscoped repository (the container
   * level singleton used by export, import and the CLI), which keeps the
   * whole-database behaviour it had before #59. The value is never applied on a
   * local store: there a graph *is* the store, so a `graphId` filter would look
   * for a property local nodes do not have and match nothing.
   */
  protected readonly graphId?: string;

  /**
   * What clears the caches an event's update or deletion makes stale (#85):
   * a cached causal chain or cycle set that ran through the event, which
   * would otherwise be served for minutes after the event changed or went.
   */
  private readonly cacheInvalidation?: EventCacheInvalidation;

  constructor(
    databaseManager: DatabaseManager | LocalDatabaseManager,
    // Kept for the DI container in src/container.ts, which still passes it.
    // The repository never reads it, so it is typed as `unknown`.
    _validationService?: unknown,
    // The container's CacheInvalidationService; anything else is ignored.
    cacheService?: unknown,
    options: GraphScopedRepositoryOptions = {}
  ) {
    this.databaseManager = databaseManager;
    this.graphId = databaseManager instanceof LocalDatabaseManager ? undefined : options.graphId;
    this.cacheInvalidation = isEventCacheInvalidation(cacheService) ? cacheService : undefined;
  }

  /** Clear the caches that held this event or a causal path through it. */
  private async invalidateCaches(id: string): Promise<void> {
    await this.cacheInvalidation?.invalidateEventCacheById(id);
  }

  /**
   * Get a session from the database manager
   */
  protected getSession(): AnySession {
    return this.databaseManager.getNeo4jSession();
  }

  /**
   * Create a new event. `fromHead`: it is written back from a stored version
   * head (a rebuild of the live store), which may hold an arc with its id from
   * before such creates were refused (#58): the head is rebuilt as it is, so
   * the other kind is not checked (local mode's one node map still refuses it).
   */
  async create(eventData: CreateEventRequest, options: { fromHead?: boolean } = {}): Promise<Event> {
    const event = buildModel(() => new Event(eventData));

    const parameters: Record<string, unknown> = {
      id: event.id,
      description: event.description,
      actor: event.actor,
      target: event.target,
      timestamp: event.timestamp.toISOString(),
      metadata: JSON.stringify(event.metadata || {}),
    };
    // A scoped repository stamps its graph on the row it writes: an unstamped
    // row would be invisible to the graph that created it.
    const graphProperty = graphPatternProperty(parameters, this.graphId);

    const query = `
      CREATE (e:Event {
        id: $id,
        description: $description,
        actor: $actor,
        target: $target,
        timestamp: datetime($timestamp),
        metadata: $metadata${graphProperty}
      })
      RETURN e
    `;

    const session = this.getSession();
    try {
      // An arc of this graph with the id: Neo4j's per-label constraint would let it through (#58).
      if (
        !options.fromHead &&
        !(this.databaseManager instanceof LocalDatabaseManager) &&
        (await idTakenBy(session, 'Arc', event.id, this.graphId))
      ) {
        throw new ValidationError(idTakenMessage('Event', event.id, 'Arc'), 'id', event.id);
      }

      const result = await runTemporal(session, query, parameters);

      if (result.records.length === 0) {
        throw new Error('Failed to create event');
      }

      return event;
    } catch (error) {
      rethrowCancellation(error);
      if (error instanceof ValidationError) throw error;
      // An id is unique within a graph (a `(graphId, id)` constraint); another graph may hold the same one.
      // The local store refuses it too, naming what holds the id: an arc, under the same node map.
      if ((error as { code?: string } | null)?.code === 'Neo.ClientError.Schema.ConstraintValidationFailed') {
        const holder = error instanceof DuplicateNodeIdError ? error.existingLabel : undefined;
        throw new ValidationError(idTakenMessage('Event', event.id, holder), 'id', event.id);
      }
      throw new Error(`Failed to create event: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Find event by ID
   */
  async findById(id: string): Promise<Event | null> {
    const parameters: Record<string, unknown> = { id };
    const graphProperty = graphPatternProperty(parameters, this.graphId);

    const query = `
      MATCH (e:Event {id: $id${graphProperty}})
      RETURN e
    `;

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);

      if (result.records.length === 0) {
        return null;
      }

      return this.mapRecordToEvent(result.records[0]);
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to find event by ID: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Find all events
   */
  async findAll(limit?: number, offset?: number): Promise<Event[]> {
    const parameters: Record<string, unknown> = {};
    const graphMap = graphPatternMap(parameters, this.graphId);

    let query = `
      MATCH (e:Event${graphMap})${graphIndexSeek('e', 'timestamp', this.graphId)}
      RETURN e
      ORDER BY e.timestamp ASC, e.id ASC
    `;

    if (limit !== undefined) {
      query += ` SKIP $offset LIMIT $limit`;
      parameters.limit = Integer.fromNumber(limit);
      parameters.offset = Integer.fromNumber(offset || 0);
    }

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return result.records.map((record) => this.mapRecordToEvent(record));
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to find events: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Find events by temporal range
   */
  async findByTimeRange(timeRange: TimeRange, limit?: number, offset?: number): Promise<Event[]> {
    const parameters: Record<string, unknown> = {
      startTime: timeRange.start.toISOString(),
      endTime: timeRange.end.toISOString(),
    };
    const graphMap = graphPatternMap(parameters, this.graphId);

    let query = `
      MATCH (e:Event${graphMap})
      WHERE e.timestamp >= datetime($startTime) AND e.timestamp <= datetime($endTime)
      RETURN e
      ORDER BY e.timestamp ASC
    `;

    if (limit !== undefined) {
      query += ` SKIP $offset LIMIT $limit`;
      parameters.limit = Integer.fromNumber(limit);
      parameters.offset = Integer.fromNumber(offset || 0);
    }

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return result.records.map((record) => this.mapRecordToEvent(record));
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to find events by time range: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Find events by actor
   */
  async findByActor(actor: string, limit?: number, offset?: number): Promise<Event[]> {
    const parameters: Record<string, unknown> = { actor };
    const graphProperty = graphPatternProperty(parameters, this.graphId);

    let query = `
      MATCH (e:Event {actor: $actor${graphProperty}})
      RETURN e
      ORDER BY e.timestamp ASC
    `;

    if (limit !== undefined) {
      query += ` SKIP $offset LIMIT $limit`;
      parameters.limit = Integer.fromNumber(limit);
      parameters.offset = Integer.fromNumber(offset || 0);
    }

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return result.records.map((record) => this.mapRecordToEvent(record));
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to find events by actor: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Find events by target
   */
  async findByTarget(target: string, limit?: number, offset?: number): Promise<Event[]> {
    const parameters: Record<string, unknown> = { target };
    const graphProperty = graphPatternProperty(parameters, this.graphId);

    let query = `
      MATCH (e:Event {target: $target${graphProperty}})
      RETURN e
      ORDER BY e.timestamp ASC
    `;

    if (limit !== undefined) {
      query += ` SKIP $offset LIMIT $limit`;
      parameters.limit = Integer.fromNumber(limit);
      parameters.offset = Integer.fromNumber(offset || 0);
    }

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return result.records.map((record) => this.mapRecordToEvent(record));
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to find events by target: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Find events by actor and time range (optimized query)
   */
  async findByActorAndTimeRange(
    actor: string,
    timeRange: TimeRange,
    limit?: number,
    offset?: number
  ): Promise<Event[]> {
    const parameters: Record<string, unknown> = {
      actor,
      startTime: timeRange.start.toISOString(),
      endTime: timeRange.end.toISOString(),
    };
    const graphMap = graphPatternMap(parameters, this.graphId);

    let query = `
      MATCH (e:Event${graphMap})
      WHERE e.actor = $actor
        AND e.timestamp >= datetime($startTime)
        AND e.timestamp <= datetime($endTime)
      RETURN e
      ORDER BY e.timestamp ASC
    `;

    if (limit !== undefined) {
      query += ` SKIP $offset LIMIT $limit`;
      parameters.limit = Integer.fromNumber(limit);
      parameters.offset = Integer.fromNumber(offset || 0);
    }

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return result.records.map((record) => this.mapRecordToEvent(record));
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to find events by actor and time range: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * The `MATCH ... WHERE ...` that selects the events a filter names: every
   * field given narrows the match (actor and target and either bound), and a
   * filter with no field matches every event of the graph. Shared by
   * {@link findMatching} and {@link countMatching} so a page and its total
   * can never be computed from different conditions.
   */
  private matchingClause(filter: EventFilter, parameters: Record<string, unknown>): string {
    const conditions: string[] = [];
    // Each list is a parameter (never text in the query), matched with `IN`:
    // in Neo4j a seek of the `(graphId, actor)` or `(graphId, target)` index
    // for each name.
    if (filter.actors !== undefined && filter.actors.length > 0) {
      parameters.actors = [...filter.actors];
      conditions.push('e.actor IN $actors');
    }
    if (filter.targets !== undefined && filter.targets.length > 0) {
      parameters.targets = [...filter.targets];
      conditions.push('e.target IN $targets');
    }
    if (filter.involving !== undefined && filter.involving.length > 0) {
      parameters.involving = [...filter.involving];
      conditions.push('(e.actor IN $involving OR e.target IN $involving)');
    }
    // Case-insensitive: both sides lowered, the text here and each field in
    // the query. No index serves `CONTAINS`, so this reads every event the
    // other conditions leave (a graph's events, at most), as a scan.
    if (filter.text !== undefined && filter.text !== '') {
      parameters.text = filter.text.toLowerCase();
      conditions.push(
        '(toLower(e.description) CONTAINS $text OR toLower(e.actor) CONTAINS $text OR toLower(e.target) CONTAINS $text)'
      );
    }
    if (filter.start !== undefined) {
      parameters.startTime = filter.start.toISOString();
      conditions.push('e.timestamp >= datetime($startTime)');
    }
    if (filter.end !== undefined) {
      parameters.endTime = filter.end.toISOString();
      conditions.push('e.timestamp <= datetime($endTime)');
    }
    // A scoped query with no bound gives the `(graphId, timestamp)` index a
    // predicate to seek with (see `graphIndexSeek`); without one, Neo4j reads
    // every graph's events and keeps this one's.
    if (this.graphId !== undefined && filter.start === undefined && filter.end === undefined) {
      conditions.push('e.timestamp IS NOT NULL');
    }
    const graphMap = graphPatternMap(parameters, this.graphId);
    const where = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
    return `MATCH (e:Event${graphMap})${this.matchingSeek(filter)}${where}`;
  }

  /**
   * The graph-scoped index {@link matchingClause} seeks, as a hint: the
   * `(graphId, actor)` or `(graphId, target)` index for a list of names
   * (both, as a union, for `involving`), else `(graphId, timestamp)`. Unhinted,
   * the planner may scan one of these indexes across every graph while its
   * statistics are older than its events; `SEEK` rules that out.
   */
  private matchingSeek(filter: EventFilter): string {
    if (this.graphId === undefined) return '';
    const seek = (property: string) => ` USING INDEX SEEK e:Event(graphId, ${property})`;
    if (filter.actors !== undefined && filter.actors.length > 0) return seek('actor');
    if (filter.targets !== undefined && filter.targets.length > 0) return seek('target');
    if (filter.involving !== undefined && filter.involving.length > 0) return seek('actor') + seek('target');
    return seek('timestamp');
  }

  /**
   * The events every given field of `filter` matches, oldest first.
   */
  async findMatching(filter: EventFilter, limit?: number, offset?: number): Promise<Event[]> {
    const parameters: Record<string, unknown> = {};
    let query = `
      ${this.matchingClause(filter, parameters)}
      RETURN e
      ORDER BY e.timestamp ASC, e.id ASC
    `;

    if (limit !== undefined) {
      query += ` SKIP $offset LIMIT $limit`;
      parameters.limit = Integer.fromNumber(limit);
      parameters.offset = Integer.fromNumber(offset || 0);
    }

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return result.records.map((record) => this.mapRecordToEvent(record));
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to find events: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * How many events {@link findMatching} would find for `filter` without a page.
   */
  async countMatching(filter: EventFilter): Promise<number> {
    const parameters: Record<string, unknown> = {};
    const query = `
      ${this.matchingClause(filter, parameters)}
      RETURN count(e) as total
    `;

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return readCount(result, 'total');
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to count events: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * `count` of the events {@link findMatching} would find, taken evenly from
   * them (every nth, with the first and the last), oldest first, and how many
   * there are: a sample that thins every part of the history alike. In Neo4j
   * the events are ordered by the graph's index and only the sample is sent.
   */
  async findSpread(filter: EventFilter, count: number): Promise<{ events: Event[]; total: number }> {
    if (this.databaseManager instanceof LocalDatabaseManager) {
      const all = await this.findMatching(filter);
      return { events: spreadPositions(all.length, count).map((at) => all[at]!), total: all.length };
    }
    const total = await this.countMatching(filter);
    if (total === 0) return { events: [], total };
    const parameters: Record<string, unknown> = {
      positions: spreadPositions(total, count).map((at) => Integer.fromNumber(at)),
    };
    const query = `
      ${this.matchingClause(filter, parameters)}
      WITH e ORDER BY e.timestamp ASC, e.id ASC
      WITH collect(e) AS matched
      UNWIND $positions AS position
      WITH matched[position] AS e WHERE e IS NOT NULL
      RETURN e
      ORDER BY e.timestamp ASC, e.id ASC
    `;
    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return { events: result.records.map((record) => this.mapRecordToEvent(record)), total };
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to sample events: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * How many of the events `filter` matches each of `parts` equal stretches
   * holds, from the first of them to the last; a stretch with none is left
   * out. One read of the events' times, by exact milliseconds, so a history
   * beyond a Date's range is counted as any other.
   */
  async periodCounts(filter: EventFilter, parts: number): Promise<EventPeriods> {
    const none: EventPeriods = { total: 0, first: null, last: null, periods: [] };
    const laidOut = (first: Date, last: Date, counts: ReadonlyMap<number, number>, width: AxisTime): EventPeriods => {
      const from = axisTimeOf(first);
      const at = (index: number) => instantOfAxisTime(from + width * BigInt(index));
      const periods = [...counts]
        .sort(([a], [b]) => a - b)
        .map(([index, count]) => ({ start: at(index) ?? first, end: at(index + 1) ?? last, count }));
      return { total: periods.reduce((sum, { count }) => sum + count, 0), first, last, periods };
    };
    // Whole milliseconds, and long enough that the last event falls in the last period.
    const widthOf = (first: Date, last: Date): AxisTime =>
      (axisTimeOf(last) - axisTimeOf(first)) / BigInt(Math.max(1, parts)) + 1n;

    if (this.databaseManager instanceof LocalDatabaseManager) {
      const events = await this.findMatching(filter);
      if (events.length === 0) return none;
      const first = events[0]!.timestamp;
      const last = events[events.length - 1]!.timestamp;
      const width = widthOf(first, last);
      const from = axisTimeOf(first);
      const counts = new Map<number, number>();
      for (const event of events) {
        const index = Number((axisTimeOf(event.timestamp) - from) / width);
        counts.set(index, (counts.get(index) ?? 0) + 1);
      }
      return laidOut(first, last, counts, width);
    }

    const parameters: Record<string, unknown> = {};
    const matching = this.matchingClause(filter, parameters);
    const session = this.getSession();
    try {
      const ends = await runTemporal(
        session,
        `${matching}
      RETURN min(e.timestamp) AS first, max(e.timestamp) AS last`,
        parameters
      );
      const firstValue = readFirstField(ends, 'first');
      if (firstValue === undefined || firstValue === null) return none;
      const first = readDate(firstValue, 'first');
      const last = readDate(readFirstField(ends, 'last'), 'last');
      const width = widthOf(first, last);
      // A 64-bit difference of times on either side of the axis would
      // overflow, so a span that long is measured in floats: near enough for
      // a period of millennia.
      const exact = axisTimeOf(last) - axisTimeOf(first) < 2n ** 62n;
      const result = await runTemporal(
        session,
        `${matching}
      WITH ${
        exact
          ? '(e.timestamp.epochMillis - $first) / $width'
          : 'toInteger((toFloat(e.timestamp.epochMillis) - toFloat($first)) / toFloat($width))'
      } AS period
      RETURN period, count(*) AS events
      ORDER BY period`,
        {
          ...parameters,
          first: Integer.fromString(axisTimeOf(first).toString()),
          width: Integer.fromString(width.toString()),
        }
      );
      const counts = new Map<number, number>();
      for (const record of result.records) {
        // An event written between the two reads may lie outside them: it counts at the nearer end.
        const period = Math.min(Math.max(readNumber(readField(record, 'period'), 'period'), 0), parts - 1);
        counts.set(period, (counts.get(period) ?? 0) + readNumber(readField(record, 'events'), 'events'));
      }
      return laidOut(first, last, counts, width);
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to count events by period: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * The events with these ids that the graph holds, oldest first; an id it
   * does not hold is left out. In Neo4j a seek of the `(graphId, id)`
   * constraint's index for each id.
   */
  async findByIds(ids: readonly string[]): Promise<Event[]> {
    if (ids.length === 0) return [];
    const parameters: Record<string, unknown> = { ids: [...new Set(ids)] };
    const graphMap = graphPatternMap(parameters, this.graphId);
    const seek = this.graphId === undefined ? '' : ' USING INDEX SEEK e:Event(graphId, id)';
    const query = `
      MATCH (e:Event${graphMap})${seek} WHERE e.id IN $ids
      RETURN e
      ORDER BY e.timestamp ASC, e.id ASC
    `;

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return result.records.map((record) => this.mapRecordToEvent(record));
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to find events by id: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * The names the graph's events give as actor or target, the most involved
   * first (then by name), with how many events each is in, on which side, and
   * the first and last of them; `text`, when given, keeps the names that hold
   * it, in any case. A page of them, and how many there are.
   *
   * Every event of the graph is read: no index answers a count per name. In
   * Neo4j that is one aggregation over the graph's `(graphId, timestamp)`
   * index; the local store has no aggregation, so its events are counted here.
   */
  async actorSummary(
    options: { limit: number; offset: number; text?: string; names?: readonly string[] } = { limit: 100, offset: 0 }
  ): Promise<{ actors: ActorSummary[]; total: number }> {
    const needle = options.text ? options.text.toLowerCase() : undefined;
    // Exact names, as an actor's own entry is looked up (#106).
    const wanted = options.names && options.names.length > 0 ? new Set(options.names) : undefined;
    if (this.databaseManager instanceof LocalDatabaseManager) {
      const byName = new Map<string, ActorSummary>();
      const nodes = await this.databaseManager.getGraphStore().getNodesByLabel('Event');
      for (const node of nodes) {
        let event: Event;
        try {
          event = this.mapRecordToEvent({ get: () => node, has: () => true });
        } catch {
          continue; // A node that is not a readable event is no one's.
        }
        for (const name of new Set([event.actor, event.target])) {
          if (!name || (needle !== undefined && !name.toLowerCase().includes(needle))) continue;
          if (wanted !== undefined && !wanted.has(name)) continue;
          const entry = byName.get(name) ?? {
            name,
            events: 0,
            asActor: 0,
            asTarget: 0,
            first: event.timestamp,
            last: event.timestamp,
          };
          entry.events += 1;
          if (event.actor === name) entry.asActor += 1;
          if (event.target === name) entry.asTarget += 1;
          if (compareInstants(event.timestamp, entry.first) < 0) entry.first = event.timestamp;
          if (compareInstants(event.timestamp, entry.last) > 0) entry.last = event.timestamp;
          byName.set(name, entry);
        }
      }
      const sorted = [...byName.values()].sort(
        (a, b) => b.events - a.events || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
      );
      return { actors: sorted.slice(options.offset, options.offset + options.limit), total: sorted.length };
    }

    const parameters: Record<string, unknown> = {
      limit: Integer.fromNumber(options.limit),
      offset: Integer.fromNumber(options.offset),
    };
    const graphMap = graphPatternMap(parameters, this.graphId);
    const nameConditions: string[] = [];
    if (needle !== undefined) {
      nameConditions.push('toLower(name) CONTAINS $text');
      parameters.text = needle;
    }
    if (wanted !== undefined) {
      nameConditions.push('name IN $names');
      parameters.names = [...wanted];
    }
    const nameFilter = nameConditions.length > 0 ? `WHERE ${nameConditions.join(' AND ')}` : '';
    // One row per name an event gives (one for an event whose actor is its target). The hint
    // keeps it to this graph's events: for the `min`/`max` of their times the planner would
    // rather scan the `timestamp` index of every graph's events.
    const byTime = this.graphId === undefined ? '' : ' USING INDEX SEEK e:Event(graphId, timestamp)';
    const names = `
      MATCH (e:Event${graphMap})${byTime}${graphIndexSeek('e', 'timestamp', this.graphId)}
      UNWIND (CASE WHEN e.actor = e.target THEN [e.actor] ELSE [e.actor, e.target] END) AS name
      WITH e, name ${nameFilter}
    `;
    const pageQuery = `
      ${names}
      WITH name, count(e) AS events,
           sum(CASE WHEN e.actor = name THEN 1 ELSE 0 END) AS asActor,
           sum(CASE WHEN e.target = name THEN 1 ELSE 0 END) AS asTarget,
           min(e.timestamp) AS first, max(e.timestamp) AS last
      RETURN name, events, asActor, asTarget, first, last
      ORDER BY events DESC, name ASC
      SKIP $offset LIMIT $limit
    `;
    const countQuery = `
      ${names}
      RETURN count(DISTINCT name) AS total
    `;

    const session = this.getSession();
    try {
      const page = await runTemporal(session, pageQuery, parameters);
      const counted = await runTemporal(session, countQuery, parameters);
      return {
        actors: page.records.map((record) => ({
          name: readString(readField(record, 'name'), 'name'),
          events: readNumber(readField(record, 'events'), 'events'),
          asActor: readNumber(readField(record, 'asActor'), 'asActor'),
          asTarget: readNumber(readField(record, 'asTarget'), 'asTarget'),
          first: readDate(readField(record, 'first'), 'first'),
          last: readDate(readField(record, 'last'), 'last'),
        })),
        total: readCount(counted, 'total'),
      };
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to summarise the actors: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Update an existing event
   */
  async update(id: string, updates: UpdateEventRequest): Promise<Event | null> {
    // First, get the existing event
    const existingEvent = await this.findById(id);
    if (!existingEvent) {
      return null;
    }

    // Create updated event to validate
    const updatedEvent = buildModel(() => existingEvent.update(updates));

    const parameters: Record<string, unknown> = {
      id,
      description: updatedEvent.description,
      actor: updatedEvent.actor,
      target: updatedEvent.target,
      timestamp: updatedEvent.timestamp.toISOString(),
      metadata: JSON.stringify(updatedEvent.metadata || {}),
    };
    // The graph filter is what stops this update from reaching an id that only
    // exists in another graph.
    const graphProperty = graphPatternProperty(parameters, this.graphId);

    const query = `
      MATCH (e:Event {id: $id${graphProperty}})
      SET e.description = $description,
          e.actor = $actor,
          e.target = $target,
          e.timestamp = datetime($timestamp),
          e.metadata = $metadata
      RETURN e
    `;

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);

      if (result.records.length === 0) {
        return null;
      }
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to update event: ${error}`);
    } finally {
      await session.close();
    }

    // A new date reorders the event's chains and can make or end a cycle.
    await this.invalidateCaches(id);
    return updatedEvent;
  }

  /**
   * Delete an event by ID
   */
  async delete(id: string): Promise<boolean> {
    const parameters: Record<string, unknown> = { id };
    const graphProperty = graphPatternProperty(parameters, this.graphId);

    // DETACH: an event's links go with it, as they do in the local store
    // (LocalGraphStore treats every node delete as a detach) and as the
    // version store's delete cascades (GraphWriteVersioningService). A plain
    // DELETE made Neo4j refuse to delete any event that had a link.
    const query = `
      MATCH (e:Event {id: $id${graphProperty}})
      DETACH DELETE e
      RETURN count(e) as deletedCount
    `;

    const session = this.getSession();
    let deleted: boolean;
    try {
      const result = await runTemporal(session, query, parameters);
      deleted = readCount(result, 'deletedCount') > 0;
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to delete event: ${error}`);
    } finally {
      await session.close();
    }

    // The event's links went with it, so a cached chain through it is wrong.
    if (deleted) await this.invalidateCaches(id);
    return deleted;
  }

  /**
   * Count total events
   */
  async count(): Promise<number> {
    const parameters: Record<string, unknown> = {};
    const graphMap = graphPatternMap(parameters, this.graphId);

    // The predicate `findAll` seeks with, so the total counts the rows its pages list.
    const query = `
      MATCH (e:Event${graphMap})${graphIndexSeek('e', 'timestamp', this.graphId)}
      RETURN count(e) as total
    `;

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return readCount(result, 'total');
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to count events: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Count events by actor
   */
  async countByActor(actor: string): Promise<number> {
    const parameters: Record<string, unknown> = { actor };
    const graphProperty = graphPatternProperty(parameters, this.graphId);

    const query = `
      MATCH (e:Event {actor: $actor${graphProperty}})
      RETURN count(e) as total
    `;

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return readCount(result, 'total');
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to count events by actor: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Count events in time range
   */
  async countByTimeRange(timeRange: TimeRange): Promise<number> {
    const parameters: Record<string, unknown> = {
      startTime: timeRange.start.toISOString(),
      endTime: timeRange.end.toISOString(),
    };
    const graphMap = graphPatternMap(parameters, this.graphId);

    const query = `
      MATCH (e:Event${graphMap})
      WHERE e.timestamp >= datetime($startTime) AND e.timestamp <= datetime($endTime)
      RETURN count(e) as total
    `;

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return readCount(result, 'total');
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to count events by time range: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Check if an event exists
   */
  async exists(id: string): Promise<boolean> {
    const parameters: Record<string, unknown> = { id };
    const graphProperty = graphPatternProperty(parameters, this.graphId);

    const query = `
      MATCH (e:Event {id: $id${graphProperty}})
      RETURN count(e) > 0 as exists
    `;

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return Boolean(readFirstField(result, 'exists'));
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to check if event exists: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Close the repository (no-op, sessions are managed per-operation)
   */
  async close(): Promise<void> {
    // Sessions are now closed after each operation
  }

  /**
   * Map Neo4j record to Event instance
   */
  protected mapRecordToEvent(record: QueryRecord): Event {
    const node = readField(record, 'e');
    if (!isGraphNode(node)) {
      throw new TypeError('Query record does not contain a node');
    }
    const properties = node.properties;

    return new Event({
      id: readOptionalString(properties.id),
      description: readString(properties.description, 'description'),
      actor: readString(properties.actor, 'actor'),
      target: readString(properties.target, 'target'),
      // Convert Neo4j DateTime to JavaScript Date
      timestamp: readDate(properties.timestamp, 'timestamp'),
      metadata: readMetadata(properties.metadata, 'metadata'),
    });
  }
}

/**
 * Query options for event searches
 */
export interface EventQueryOptions {
  limit?: number;
  offset?: number;
  orderBy?: 'timestamp' | 'actor' | 'target';
  orderDirection?: 'ASC' | 'DESC';
}

/**
 * Event search filters
 */
export interface EventSearchFilters {
  actor?: string;
  target?: string;
  timeRange?: TimeRange;
  description?: string; // For text search
}

/**
 * Extended EventRepository with advanced search capabilities
 */
export class AdvancedEventRepository extends EventRepository {
  /**
   * Search events with multiple filters
   */
  async search(filters: EventSearchFilters, options: EventQueryOptions = {}): Promise<Event[]> {
    const conditions: string[] = [];
    const parameters: Record<string, unknown> = {};

    // Build WHERE conditions
    if (filters.actor) {
      conditions.push('e.actor = $actor');
      parameters.actor = filters.actor;
    }

    if (filters.target) {
      conditions.push('e.target = $target');
      parameters.target = filters.target;
    }

    if (filters.timeRange) {
      conditions.push('e.timestamp >= datetime($startTime) AND e.timestamp <= datetime($endTime)');
      parameters.startTime = filters.timeRange.start.toISOString();
      parameters.endTime = filters.timeRange.end.toISOString();
    }

    if (filters.description) {
      conditions.push('toLower(e.description) CONTAINS toLower($description)');
      parameters.description = filters.description;
    }

    // Build query. The graph filter goes inside the pattern, so a search scoped
    // to one graph cannot return another graph's events.
    let query = `MATCH (e:Event${graphPatternMap(parameters, this.graphId)})`;

    if (conditions.length > 0) {
      query += ` WHERE ${conditions.join(' AND ')}`;
    }

    query += ' RETURN e';

    // Add ordering
    const orderBy = options.orderBy || 'timestamp';
    const orderDirection = options.orderDirection || 'ASC';
    query += ` ORDER BY e.${orderBy} ${orderDirection}`;

    // Add pagination
    if (options.limit !== undefined) {
      query += ` SKIP $offset LIMIT $limit`;
      parameters.limit = Integer.fromNumber(options.limit);
      parameters.offset = Integer.fromNumber(options.offset || 0);
    }

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return result.records.map((record) => this.mapRecordToEvent(record));
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to search events: ${error}`);
    } finally {
      await session.close();
    }
  }
}
