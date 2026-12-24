import { rethrowCancellation } from '@/utils/requestBudget';
import { Session, Integer } from 'neo4j-driver';
import { Arc, CreateArcRequest, UpdateArcRequest } from '../models/Arc';
import { type WorldCalendarSet, compareInstants } from '@althistory/calendar';
import { namedMoment } from '../utils/historicalDate';
import { shortName } from '../utils/shortName';
import { ValidationError, buildModel } from '../utils/errors';
import { TimeRange } from '../models/Event';
import { readInstantValue, runTemporal } from '../utils/temporal';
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

/** A node as projected by `RETURN a` / `RETURN child` / `RETURN parent`. */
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

/** The filters of an arc list: those given apply together, and either bound may be given alone. */
export interface ArcFilter {
  level?: number;
  /** Arcs still running after this moment. */
  start?: Date;
  /** Arcs begun before this moment. */
  end?: Date;
}

/**
 * How a write is judged. `validated`: the arc hierarchy has already judged the
 * write (its parent, level and time span, against the state it ends in), or
 * the arc comes from a stored head being rebuilt, so the time check against
 * the parent as the store holds it right now is skipped.
 */
export interface ArcWriteOptions {
  validated?: boolean;
  /**
   * Written back from a stored version head (a rebuild of the live store),
   * which may hold an event with the arc's id from before such creates were
   * refused (#58): the head is rebuilt as it is, so the other kind is not
   * checked (local mode's one node map still refuses it).
   */
  fromHead?: boolean;
}

/**
 * Repository for Arc operations using Neo4j or LocalGraphStore
 */
export class ArcRepository {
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

  /** The graph's world calendars, if any, for the dates a refusal names; read only when something is refused. */
  private readonly calendarOf?: () => Promise<WorldCalendarSet | undefined>;

  constructor(
    databaseManager: DatabaseManager | LocalDatabaseManager,
    // Kept for the DI container in src/container.ts, which still passes these.
    // The repository never reads them, so they are typed as `unknown`.
    _validationService?: unknown,
    _temporalService?: unknown,
    _cacheService?: unknown,
    options: GraphScopedRepositoryOptions & { calendarOf?: () => Promise<WorldCalendarSet | undefined> } = {}
  ) {
    this.databaseManager = databaseManager;
    this.calendarOf = options.calendarOf;
    this.graphId = databaseManager instanceof LocalDatabaseManager ? undefined : options.graphId;
  }

  /**
   * Get a session from the database manager
   */
  protected getSession(): AnySession {
    return this.databaseManager.getNeo4jSession();
  }

  /**
   * Create a new arc with temporal boundary validation
   */
  async create(arcData: CreateArcRequest, options: ArcWriteOptions = {}): Promise<Arc> {
    const arc = buildModel(() => new Arc(arcData));

    // An arc lies within its parent's time span (the hierarchy has judged it
    // already when it passes `validated`, or when a stored head is rebuilt).
    if (!options.validated) await this.validateTemporalBoundaries(arc);

    const parameters: Record<string, unknown> = {
      id: arc.id,
      name: arc.name,
      description: arc.description || null,
      start_time: arc.start_time.toISOString(),
      end_time: arc.end_time.toISOString(),
      level: arc.level,
      metadata: JSON.stringify(arc.metadata || {}),
    };
    // A scoped repository stamps its graph on the row it writes: an unstamped
    // row would be invisible to the graph that created it.
    const graphProperty = graphPatternProperty(parameters, this.graphId);

    const query = `
      CREATE (a:Arc {
        id: $id,
        name: $name,
        description: $description,
        start_time: datetime($start_time),
        end_time: datetime($end_time),
        level: $level,
        metadata: $metadata${graphProperty}
      })
      RETURN a
    `;

    const session = this.getSession();
    try {
      // An event of this graph with the id: Neo4j's per-label constraint would let it through (#58).
      if (
        !options.fromHead &&
        !(this.databaseManager instanceof LocalDatabaseManager) &&
        (await idTakenBy(session, 'Event', arc.id, this.graphId))
      ) {
        throw new ValidationError(idTakenMessage('Arc', arc.id, 'Event'), 'id', arc.id);
      }

      const result = await runTemporal(session, query, parameters);

      if (result.records.length === 0) {
        throw new Error('Failed to create arc');
      }

      return arc;
    } catch (error) {
      rethrowCancellation(error);
      if (error instanceof ValidationError) throw error;
      // The graph store holds one arc per id in a graph (a `(graphId, id)` uniqueness constraint): an id
      // another arc of this graph has is a refusal that names it, not a store failure. Another graph's arc may hold it.
      // The local store refuses it too, naming what holds the id: an event, under the same node map.
      if ((error as { code?: string } | null)?.code === 'Neo.ClientError.Schema.ConstraintValidationFailed') {
        const holder = error instanceof DuplicateNodeIdError ? error.existingLabel : undefined;
        throw new ValidationError(idTakenMessage('Arc', arc.id, holder), 'id', arc.id);
      }
      throw new Error(`Failed to create arc: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Find arc by ID
   */
  async findById(id: string): Promise<Arc | null> {
    const parameters: Record<string, unknown> = { id };
    const graphProperty = graphPatternProperty(parameters, this.graphId);

    const query = `
      MATCH (a:Arc {id: $id${graphProperty}})
      RETURN a
    `;

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);

      if (result.records.length === 0) {
        return null;
      }

      return this.mapRecordToArc(result.records[0]);
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to find arc by ID: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Find all arcs
   */
  async findAll(limit?: number, offset?: number): Promise<Arc[]> {
    const parameters: Record<string, unknown> = {};
    const graphMap = graphPatternMap(parameters, this.graphId);

    let query = `
      MATCH (a:Arc${graphMap})${graphIndexSeek('a', 'level', this.graphId)}
      RETURN a
      ORDER BY a.level ASC, a.start_time ASC
    `;

    if (limit !== undefined) {
      query += ` SKIP $offset LIMIT $limit`;
      parameters.limit = Integer.fromNumber(limit);
      parameters.offset = Integer.fromNumber(offset || 0);
    }

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return result.records.map((record) => this.mapRecordToArc(record));
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to find arcs: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * The `MATCH ... WHERE ...` that selects the arcs a filter names, shared by
   * {@link findMatching} and {@link countMatching} so a page and its total are
   * of the same arcs. Every field given narrows it; an arc matches a range it
   * overlaps, either bound of which may be given alone.
   */
  private matchingClause(filter: ArcFilter, parameters: Record<string, unknown>): string {
    const conditions: string[] = [];
    if (filter.level !== undefined) {
      parameters.level = filter.level;
      conditions.push('a.level = $level');
    }
    if (filter.end !== undefined) {
      parameters.endTime = filter.end.toISOString();
      conditions.push('a.start_time < datetime($endTime)');
    }
    if (filter.start !== undefined) {
      parameters.startTime = filter.start.toISOString();
      conditions.push('a.end_time > datetime($startTime)');
    }
    const graphMap = graphPatternMap(parameters, this.graphId);
    return `MATCH (a:Arc${graphMap})${conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : ''}`;
  }

  /** The arcs every given field of `filter` matches, earliest first. */
  async findMatching(filter: ArcFilter, limit?: number, offset?: number): Promise<Arc[]> {
    const parameters: Record<string, unknown> = {};
    let query = `
      ${this.matchingClause(filter, parameters)}
      RETURN a
      ORDER BY a.start_time ASC, a.id ASC
    `;

    if (limit !== undefined) {
      query += ` SKIP $offset LIMIT $limit`;
      parameters.limit = Integer.fromNumber(limit);
      parameters.offset = Integer.fromNumber(offset || 0);
    }

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return result.records.map((record) => this.mapRecordToArc(record));
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to find arcs: ${error}`);
    } finally {
      await session.close();
    }
  }

  /** How many arcs {@link findMatching} would find for `filter` without a page. */
  async countMatching(filter: ArcFilter): Promise<number> {
    const parameters: Record<string, unknown> = {};
    const query = `
      ${this.matchingClause(filter, parameters)}
      RETURN count(a) as total
    `;

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return readCount(result, 'total');
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to count arcs: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Find arcs by level
   */
  async findByLevel(level: number, limit?: number, offset?: number): Promise<Arc[]> {
    const parameters: Record<string, unknown> = { level };
    const graphProperty = graphPatternProperty(parameters, this.graphId);

    let query = `
      MATCH (a:Arc {level: $level${graphProperty}})
      RETURN a
      ORDER BY a.start_time ASC
    `;

    if (limit !== undefined) {
      query += ` SKIP $offset LIMIT $limit`;
      parameters.limit = Integer.fromNumber(limit);
      parameters.offset = Integer.fromNumber(offset || 0);
    }

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return result.records.map((record) => this.mapRecordToArc(record));
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to find arcs by level: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Find overlapping arcs within a time range
   */
  async findOverlappingArcs(timeRange: TimeRange, limit?: number, offset?: number): Promise<Arc[]> {
    const parameters: Record<string, unknown> = {
      startTime: timeRange.start.toISOString(),
      endTime: timeRange.end.toISOString(),
    };
    const graphMap = graphPatternMap(parameters, this.graphId);

    let query = `
      MATCH (a:Arc${graphMap})
      WHERE a.start_time < datetime($endTime) AND a.end_time > datetime($startTime)
      RETURN a
      ORDER BY a.start_time ASC
    `;

    if (limit !== undefined) {
      query += ` SKIP $offset LIMIT $limit`;
      parameters.limit = Integer.fromNumber(limit);
      parameters.offset = Integer.fromNumber(offset || 0);
    }

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return result.records.map((record) => this.mapRecordToArc(record));
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to find overlapping arcs: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Find arcs that completely contain the given time range
   */
  async findContainingArcs(timeRange: TimeRange, limit?: number, offset?: number): Promise<Arc[]> {
    const parameters: Record<string, unknown> = {
      startTime: timeRange.start.toISOString(),
      endTime: timeRange.end.toISOString(),
    };
    const graphMap = graphPatternMap(parameters, this.graphId);

    let query = `
      MATCH (a:Arc${graphMap})
      WHERE a.start_time <= datetime($startTime) AND a.end_time >= datetime($endTime)
      RETURN a
      ORDER BY a.level ASC, a.start_time ASC
    `;

    if (limit !== undefined) {
      query += ` SKIP $offset LIMIT $limit`;
      parameters.limit = Integer.fromNumber(limit);
      parameters.offset = Integer.fromNumber(offset || 0);
    }

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return result.records.map((record) => this.mapRecordToArc(record));
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to find containing arcs: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Find nested arcs (child arcs within a parent arc)
   */
  async findNestedArcs(parentArcId: string, limit?: number, offset?: number): Promise<Arc[]> {
    const parameters: Record<string, unknown> = { parentId: parentArcId };
    // Both ends are pinned: a parent in this graph must not pull in a child from
    // another one.
    const graphProperty = graphPatternProperty(parameters, this.graphId);
    const graphMap = graphPatternMap(parameters, this.graphId);

    const query = `
      MATCH (parent:Arc {id: $parentId${graphProperty}})
      MATCH (child:Arc${graphMap})
      WHERE child.start_time >= parent.start_time
        AND child.end_time <= parent.end_time
        AND child.id <> parent.id
        AND child.level > parent.level
      RETURN child
      ORDER BY child.level ASC, child.start_time ASC
      ${limit !== undefined ? 'SKIP $offset LIMIT $limit' : ''}
    `;

    if (limit !== undefined) {
      parameters.limit = Integer.fromNumber(limit);
      parameters.offset = Integer.fromNumber(offset || 0);
    }

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return result.records.map((record) => this.mapRecordToArc(record));
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to find nested arcs: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Find direct child arcs (immediate children only)
   */
  async findDirectChildren(parentArcId: string): Promise<Arc[]> {
    const parameters: Record<string, unknown> = { parentId: parentArcId };
    const graphProperty = graphPatternProperty(parameters, this.graphId);
    const graphMap = graphPatternMap(parameters, this.graphId);

    const query = `
      MATCH (parent:Arc {id: $parentId${graphProperty}})
      MATCH (child:Arc${graphMap})
      WHERE child.start_time >= parent.start_time
        AND child.end_time <= parent.end_time
        AND child.id <> parent.id
        AND child.level = parent.level + 1
      RETURN child
      ORDER BY child.start_time ASC
    `;

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return result.records.map((record) => this.mapRecordToArc(record));
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to find direct children: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Find parent arcs that contain the given arc
   */
  async findParentArcs(childArcId: string): Promise<Arc[]> {
    const parameters: Record<string, unknown> = { childId: childArcId };
    const graphProperty = graphPatternProperty(parameters, this.graphId);
    const graphMap = graphPatternMap(parameters, this.graphId);

    const query = `
      MATCH (child:Arc {id: $childId${graphProperty}})
      MATCH (parent:Arc${graphMap})
      WHERE parent.start_time <= child.start_time
        AND parent.end_time >= child.end_time
        AND parent.id <> child.id
        AND parent.level < child.level
      RETURN parent
      ORDER BY parent.level DESC
    `;

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return result.records.map((record) => this.mapRecordToArc(record));
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to find parent arcs: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Update an existing arc with temporal boundary validation
   */
  async update(id: string, updates: UpdateArcRequest, options: ArcWriteOptions = {}): Promise<Arc | null> {
    // First, get the existing arc
    const existingArc = await this.findById(id);
    if (!existingArc) {
      return null;
    }

    // Create updated arc to validate
    let updatedArc = buildModel(() => existingArc.update(updates));

    // An arc moved to the top level (0) has no parent. The CLI, MCP and the
    // generator record the parent in `metadata.parentArcId`, which the export
    // reads as `parent_arc_id`, so a promoted arc that kept it failed the
    // importer's hierarchy check. It is cleared here, where the update is
    // applied, so the live arc and its version agree.
    //
    // Only then: a parent is not judged against the parent's level as the
    // store holds it now. A subtree moved child first (a batch, two PUTs, an
    // import) passes through levels that do not fit yet, and clearing the
    // parent of an arc above level 0 never makes it valid (a root arc must be
    // level 0), so it would only lose the parent.
    if (updatedArc.level === 0 && existingArc.level !== 0) {
      const parentId = updatedArc.metadata?.parentArcId;
      if (parentId !== undefined) {
        const { parentArcId: _promoted, ...metadata } = updatedArc.metadata ?? {};
        updatedArc = buildModel(() => updatedArc.update({ metadata }));
      }
    }

    // Validate temporal boundaries
    // Judged when the arc's span or its recorded parent changes: an edit that
    // moves neither (a rename, a description) must not be refused for how the
    // arc already sat, as an arc stored before the rule does.
    const placeChanged =
      compareInstants(updatedArc.start_time, existingArc.start_time) !== 0 ||
      compareInstants(updatedArc.end_time, existingArc.end_time) !== 0 ||
      (updatedArc.metadata?.parentArcId ?? null) !== (existingArc.metadata?.parentArcId ?? null);
    if (!options.validated && placeChanged) await this.validateTemporalBoundaries(updatedArc, existingArc);

    const parameters: Record<string, unknown> = {
      id,
      name: updatedArc.name,
      description: updatedArc.description || null,
      start_time: updatedArc.start_time.toISOString(),
      end_time: updatedArc.end_time.toISOString(),
      level: updatedArc.level,
      metadata: JSON.stringify(updatedArc.metadata || {}),
    };
    // The graph filter is what stops this update from reaching an id that only
    // exists in another graph.
    const graphProperty = graphPatternProperty(parameters, this.graphId);

    const query = `
      MATCH (a:Arc {id: $id${graphProperty}})
      SET a.name = $name,
          a.description = $description,
          a.start_time = datetime($start_time),
          a.end_time = datetime($end_time),
          a.level = $level,
          a.metadata = $metadata
      RETURN a
    `;

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);

      if (result.records.length === 0) {
        return null;
      }

      return updatedArc;
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to update arc: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Set an arc's level and metadata (where its parent is recorded) and nothing
   * else. This is how the arc hierarchy moves a subtree: raising the children
   * of a deleted arc, or following a parent whose level changed. The arc is
   * judged as any write is (it must lie within the parent it now names) unless
   * the hierarchy has judged the whole move already (`validated`).
   */
  async setHierarchy(
    id: string,
    hierarchy: { level: number; metadata: Record<string, unknown> },
    options: ArcWriteOptions = {}
  ): Promise<Arc | null> {
    const existing = await this.findById(id);
    if (!existing) return null;
    const next = existing.update(hierarchy);
    // Judged as any write is: the arc must lie within the parent it now names.
    if (!options.validated) await this.validateTemporalBoundaries(next);

    const parameters: Record<string, unknown> = {
      id,
      level: next.level,
      metadata: JSON.stringify(next.metadata || {}),
    };
    const graphProperty = graphPatternProperty(parameters, this.graphId);
    const query = `
      MATCH (a:Arc {id: $id${graphProperty}})
      SET a.level = $level,
          a.metadata = $metadata
      RETURN a
    `;

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return result.records.length === 0 ? null : next;
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to set arc hierarchy: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Delete an arc by ID
   */
  async delete(id: string): Promise<boolean> {
    const parameters: Record<string, unknown> = { id };
    const graphProperty = graphPatternProperty(parameters, this.graphId);

    const query = `
      MATCH (a:Arc {id: $id${graphProperty}})
      DELETE a
      RETURN count(a) as deletedCount
    `;

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return readCount(result, 'deletedCount') > 0;
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to delete arc: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Count total arcs
   */
  async count(): Promise<number> {
    const parameters: Record<string, unknown> = {};
    const graphMap = graphPatternMap(parameters, this.graphId);

    // The predicate `findAll` seeks with, so the total counts the rows its pages list.
    const query = `
      MATCH (a:Arc${graphMap})${graphIndexSeek('a', 'level', this.graphId)}
      RETURN count(a) as total
    `;

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return readCount(result, 'total');
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to count arcs: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Count arcs by level
   */
  async countByLevel(level: number): Promise<number> {
    const parameters: Record<string, unknown> = { level };
    const graphProperty = graphPatternProperty(parameters, this.graphId);

    const query = `
      MATCH (a:Arc {level: $level${graphProperty}})
      RETURN count(a) as total
    `;

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return readCount(result, 'total');
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to count arcs by level: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Check if an arc exists
   */
  async exists(id: string): Promise<boolean> {
    const parameters: Record<string, unknown> = { id };
    const graphProperty = graphPatternProperty(parameters, this.graphId);

    const query = `
      MATCH (a:Arc {id: $id${graphProperty}})
      RETURN count(a) > 0 as exists
    `;

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return Boolean(readFirstField(result, 'exists'));
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to check if arc exists: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * The temporal rule is parent-based: an arc lies within its own parent's time
   * span (start at or after the parent's start, end at or before its end). A
   * root has no constraint from other arcs, and arcs in different branches
   * overlap freely at any level. The parent here is the one the arc's metadata
   * records (`parentArcId`); a parent only the version head records is judged
   * by the arc hierarchy (`ArcHierarchyService`), which every hierarchical
   * write passes through. Throws a 400.
   *
   * With `existing` (an update that changes the span), the arc's recorded
   * children must also still lie within it.
   */
  private async validateTemporalBoundaries(arc: Arc, existing?: Arc): Promise<void> {
    const parentId = typeof arc.metadata?.parentArcId === 'string' ? arc.metadata.parentArcId : '';
    if (parentId && parentId !== arc.id) {
      const parent = await this.findById(parentId);
      if (
        parent &&
        (compareInstants(arc.start_time, parent.start_time) < 0 || compareInstants(arc.end_time, parent.end_time) > 0)
      ) {
        const span = await this.spanText();
        throw new ValidationError(
          `Temporal boundary violation: Arc "${shortName(arc.name)}" (${span(arc)}) must lie within its parent "${shortName(parent.name)}" (${span(parent)})`,
          'start_time'
        );
      }
    }
    const spanChanged =
      existing &&
      (compareInstants(arc.start_time, existing.start_time) !== 0 ||
        compareInstants(arc.end_time, existing.end_time) !== 0);
    if (existing && spanChanged) {
      for (const child of await this.findAll()) {
        if (child.id === arc.id || child.metadata?.parentArcId !== arc.id) continue;
        if (
          compareInstants(child.start_time, arc.start_time) < 0 ||
          compareInstants(child.end_time, arc.end_time) > 0
        ) {
          const span = await this.spanText();
          throw new ValidationError(
            `Temporal boundary violation: Arc "${shortName(arc.name)}" would no longer contain its child "${shortName(child.name)}" (${span(child)})`,
            'start_time'
          );
        }
      }
    }
  }

  /** How a refusal writes an arc's span: in the graph's world calendar when it has one, else as it is typed. */
  private async spanText(): Promise<(arc: Arc) => string> {
    const calendar = await this.calendarOf?.();
    const when = (at: Date): string => namedMoment(at, calendar);
    return (arc) => `${when(arc.start_time)} to ${when(arc.end_time)}`;
  }

  /**
   * Alias for findOverlappingArcs for backward compatibility
   */
  async findOverlapping(timeRange: TimeRange, limit?: number, offset?: number): Promise<Arc[]> {
    return this.findOverlappingArcs(timeRange, limit, offset);
  }

  /**
   * Close the repository (no-op, sessions are managed per-operation)
   */
  async close(): Promise<void> {
    // Sessions are now closed after each operation
  }

  /**
   * Map Neo4j record to Arc instance
   */
  protected mapRecordToArc(record: QueryRecord): Arc {
    const node = readField(record, 'a') || readField(record, 'child') || readField(record, 'parent');
    if (!isGraphNode(node)) {
      throw new TypeError('Query record does not contain a node');
    }
    const properties = node.properties;

    return new Arc({
      id: readOptionalString(properties.id),
      name: readString(properties.name, 'name'),
      description: properties.description ? readString(properties.description, 'description') : undefined,
      // Convert Neo4j DateTime to JavaScript Date
      start_time: readDate(properties.start_time, 'start_time'),
      end_time: readDate(properties.end_time, 'end_time'),
      level: readNumber(properties.level, 'level'),
      metadata: readMetadata(properties.metadata, 'metadata'),
    });
  }
}

/**
 * Query options for arc searches
 */
export interface ArcQueryOptions {
  limit?: number;
  offset?: number;
  orderBy?: 'start_time' | 'end_time' | 'level' | 'name';
  orderDirection?: 'ASC' | 'DESC';
}

/**
 * Arc search filters
 */
export interface ArcSearchFilters {
  name?: string;
  level?: number;
  timeRange?: TimeRange;
  description?: string;
  minLevel?: number;
  maxLevel?: number;
}

/**
 * Extended ArcRepository with advanced search and hierarchy operations
 */
export class AdvancedArcRepository extends ArcRepository {
  /**
   * Search arcs with multiple filters
   */
  async search(filters: ArcSearchFilters, options: ArcQueryOptions = {}): Promise<Arc[]> {
    const conditions: string[] = [];
    const parameters: Record<string, unknown> = {};

    // Build WHERE conditions
    if (filters.name) {
      conditions.push('toLower(a.name) CONTAINS toLower($name)');
      parameters.name = filters.name;
    }

    if (filters.level !== undefined) {
      conditions.push('a.level = $level');
      parameters.level = filters.level;
    }

    if (filters.minLevel !== undefined) {
      conditions.push('a.level >= $minLevel');
      parameters.minLevel = filters.minLevel;
    }

    if (filters.maxLevel !== undefined) {
      conditions.push('a.level <= $maxLevel');
      parameters.maxLevel = filters.maxLevel;
    }

    if (filters.timeRange) {
      conditions.push('a.start_time < datetime($endTime) AND a.end_time > datetime($startTime)');
      parameters.startTime = filters.timeRange.start.toISOString();
      parameters.endTime = filters.timeRange.end.toISOString();
    }

    if (filters.description) {
      conditions.push('toLower(a.description) CONTAINS toLower($description)');
      parameters.description = filters.description;
    }

    // Build query. The graph filter goes inside the pattern, so a search scoped
    // to one graph cannot return another graph's arcs.
    let query = `MATCH (a:Arc${graphPatternMap(parameters, this.graphId)})`;

    if (conditions.length > 0) {
      query += ` WHERE ${conditions.join(' AND ')}`;
    }

    query += ' RETURN a';

    // Add ordering
    const orderBy = options.orderBy || 'start_time';
    const orderDirection = options.orderDirection || 'ASC';
    query += ` ORDER BY a.${orderBy} ${orderDirection}`;

    // Add pagination
    if (options.limit !== undefined) {
      query += ` SKIP $offset LIMIT $limit`;
      parameters.limit = Integer.fromNumber(options.limit);
      parameters.offset = Integer.fromNumber(options.offset || 0);
    }

    const session = this.getSession();
    try {
      const result = await runTemporal(session, query, parameters);
      return result.records.map((record) => this.mapRecordToArc(record));
    } catch (error) {
      rethrowCancellation(error);
      throw new Error(`Failed to search arcs: ${error}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Get arc hierarchy tree starting from a root arc
   */
  async getHierarchyTree(rootArcId: string, maxDepth?: number): Promise<ArcHierarchyNode> {
    const rootArc = await this.findById(rootArcId);
    if (!rootArc) {
      throw new Error(`Root arc not found: ${rootArcId}`);
    }

    const hierarchyNode: ArcHierarchyNode = {
      arc: rootArc,
      children: [],
    };

    await this.buildHierarchyTree(hierarchyNode, maxDepth);
    return hierarchyNode;
  }

  /**
   * Recursively build hierarchy tree
   */
  private async buildHierarchyTree(node: ArcHierarchyNode, maxDepth?: number): Promise<void> {
    if (maxDepth !== undefined && node.arc.level >= maxDepth) {
      return;
    }

    const children = await this.findDirectChildren(node.arc.id);

    for (const child of children) {
      const childNode: ArcHierarchyNode = {
        arc: child,
        children: [],
      };

      node.children.push(childNode);
      await this.buildHierarchyTree(childNode, maxDepth);
    }
  }
}

/**
 * Arc hierarchy node for tree representation
 */
export interface ArcHierarchyNode {
  arc: Arc;
  children: ArcHierarchyNode[];
}
