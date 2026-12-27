import { namedMoment } from '@/utils/historicalDate';
import { shortName } from '@/utils/shortName';
import { rethrowCancellation } from '@/utils/requestBudget';
import { randomUUID } from 'crypto';
import { Event } from '@/models';
import {
  CausalRelationship,
  CausalPath,
  CausalCycle,
  CausalRelationshipType,
  CausalValidationResult,
} from '@/models/relationships';
import { getDatabaseManager, DatabaseManager, LocalDatabaseManager, LocalSession } from '@/utils/database';
import { LocalGraphStore, GraphProperties, GraphParameters, GraphRelationship } from '@/utils/LocalGraphStore';
import { CausalParadoxError, ValidationError, DatabaseError, NotFoundError } from '@/utils/errors';
import { overTextLimits } from '@/utils/inputLimits';
import { isScore } from './entityRules';
import { getCacheManager, CacheKeyGenerator } from '@/utils/cache';
import { CacheInvalidationService } from './CacheInvalidationService';
import { loadConfig } from '@/utils/config';
import { type CausalPair, isTemporalInversion, isSimultaneous, newlyInvertedLinks } from '@/utils/causalOrder';
import { readInstantValue } from '@/utils/temporal';
import { createLogger } from '@/utils/logger';
import {
  canonicalCycles,
  type CausalWalkLink,
  findCausalCycles,
  MAX_CAUSAL_WALK_RESULTS,
  MAX_CYCLE_LENGTH,
  walkCausalChains,
  withinBounds,
} from './causalWalks';
import {
  addGraphCondition,
  causalRelationshipPattern,
  graphPatternMap as graphNodeMap,
  graphPatternProperty,
  graphPropertyEntry,
  whereClause,
} from '@/repositories/graphScope';
import { int } from 'neo4j-driver';
import { type WorldCalendarSet, toAxisTime } from '@althistory/calendar';
import {
  type CausalGraphPart,
  causalNeighbourhood,
  causalOverview,
  inMemoryNeighbourhoodSource,
  type NeighbourhoodSource,
} from './causalNeighbourhood';

/** A count column: an `Integer` from Neo4j, a number from the local store. */
function readCountValue(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'object' && value !== null && 'toNumber' in value && typeof value.toNumber === 'function') {
    return (value as { toNumber(): number }).toNumber();
  }
  return 0;
}

const logger = createLogger('CausalService');

/**
 * The most rows the cloud cycle query reads. Each cycle comes once, but a
 * path through one event twice is a row too, and dropped: room for both.
 */
const CYCLE_ROW_LIMIT = MAX_CAUSAL_WALK_RESULTS * 2 + 1;

/** The most hops a cached chain or cycle answer holds; a bigger one is computed again. */
const MAX_CACHED_WALK_HOPS = 20_000;

/**
 * Property bag accepted by `LocalGraphStore.updateRelationship` for a CAUSES edge.
 * Only the properties being changed are set, plus the `updated_at` stamp.
 */
type RelationshipUpdateProperties = {
  weight?: number;
  confidence?: number;
  evidence?: string;
  relationship_type?: string;
  updated_at?: string;
};

/**
 * Query parameters for the dynamic Neo4j SET clause built in updateCausalLink.
 */
type RelationshipQueryParams = RelationshipUpdateProperties & {
  causeEventId: string;
  effectEventId: string;
  linkId?: string;
  relationshipType?: string;
};

/**
 * Shape of the relationship maps returned by the causal-cycle Cypher query.
 */
type StoredRelationshipProperties = {
  weight: number;
  evidence: string;
  confidence: number;
  relationship_type: CausalRelationshipType;
};

/**
 * Property bags are untyped by nature, so read the values this service knows how
 * to handle and fall back when the stored value has a different shape.
 */
function readNumberProperty(properties: GraphProperties, key: string, fallback: number): number {
  const value = properties[key];
  return typeof value === 'number' ? value : fallback;
}

function readStringProperty(properties: GraphProperties, key: string, fallback: string): string {
  const value = properties[key];
  return typeof value === 'string' ? value : fallback;
}

function readRelationshipTypeProperty(
  properties: GraphProperties,
  fallback: CausalRelationshipType
): CausalRelationshipType {
  const value = properties.relationship_type;
  return typeof value === 'string' && isCausalRelationshipType(value) ? value : fallback;
}

function isCausalRelationshipType(value: string): value is CausalRelationshipType {
  return value === 'direct' || value === 'indirect' || value === 'contributory';
}

/**
 * A causal relationship as stored in the live store, including its identity.
 *
 * `createCausalLink` / `updateCausalLink` return this. The id is the link's
 * own, stored with it: the `LocalGraphStore` edge id in local mode, and an `id`
 * property on the Neo4j edge in cloud mode, so two links between the same two
 * events have two ids in both. A cloud link made before that property existed
 * is named once, at startup, by `migrateCausalLinkIds` (the oldest edge of a
 * pair takes `cause->effect`, the id older versions used; the others take
 * `link_<uuid>`); a read never writes. Until that has run, a reader names such
 * an edge `cause->effect` too. Callers
 * that bridge the live store to the version store need the id, which the plain
 * `CausalRelationship` lacks.
 */
export interface StoredCausalRelationship {
  id: string;
  cause_event_id: string;
  effect_event_id: string;
  weight: number;
  evidence: string;
  confidence: number;
  relationship_type: CausalRelationshipType;
}

/**
 * Additive construction options for graph-scoped causal access.
 *
 * Both fields are optional so every pre-existing `new CausalService()` caller
 * keeps resolving the process-wide singleton. A request-scoped caller supplies
 * the graph's live store and id so reads, writes and caches stay inside one
 * graph.
 */
export interface CausalServiceOptions {
  /** Live store this service is bound to. Defaults to the singleton's store. */
  graphStore?: LocalGraphStore;
  /** Graph id used to namespace cached results so they cannot cross graphs. */
  graphId?: string;
  /** The graph's world calendars, if any, for the dates a refusal names; read only when something is refused. */
  calendarOf?: () => Promise<WorldCalendarSet | undefined>;
}

/** An event of a causal pair, as a refusal names it. */
type OrderedEvent = Pick<Event, 'id' | 'timestamp'> & { description?: string; metadata?: Record<string, unknown> };

/**
 * The slice of a driver session this service uses. Both `neo4j-driver`'s
 * `Session` and the local `LocalSession` satisfy it, so a graph-bound session
 * and the singleton session can flow through one typed accessor without `any`.
 */
interface CausalSession {
  run(query: string, parameters?: GraphParameters): Promise<CausalQueryResult>;
  close(): Promise<void>;
}

/**
 * Structural record surface shared by the Neo4j and local drivers.
 *
 * `get` returns `unknown` deliberately: a driver record is untyped at this
 * boundary, and each caller narrows the column it asked for. Naming that
 * `unknown` would not add information, so it is spelled out.
 */
interface CausalQueryRecord {
  get(key: string): unknown;
}

/** Result set whose records expose {@link CausalQueryRecord}. */
interface CausalQueryResult {
  records: readonly CausalQueryRecord[];
}

/**
 * Service for managing causal relationships and chain analysis
 */
/**
 * How a link's text is judged. A link made from text a person, a program or a
 * model sends now is held to the length limits (#86); one that carries text a
 * graph already held (an import of an export, a validator repair that turns a
 * stored link round) is not, so that an old export still loads whatever it
 * holds, as `utils/inputLimits.ts` promises.
 */
export interface LinkTextOptions {
  /** The text was stored before: no length limit. */
  storedText?: boolean;
}

/**
 * The problems with a causal relationship's own fields.
 *
 * The CLI's dry run asks the same question, so that the dry run and the
 * real run count the same links.
 */
export function validateCausalRelationshipFields(
  relationship: CausalRelationship,
  options: LinkTextOptions = {}
): string[] {
  const errors: string[] = [];

  // Validate weight (0.0 to 1.0)
  if (!isScore(relationship.weight)) {
    errors.push('Weight must be a number between 0.0 and 1.0');
  }

  // Validate confidence (0.0 to 1.0)
  if (!isScore(relationship.confidence)) {
    errors.push('Confidence must be a number between 0.0 and 1.0');
  }

  // Validate evidence
  if (
    !relationship.evidence ||
    typeof relationship.evidence !== 'string' ||
    relationship.evidence.trim().length === 0
  ) {
    errors.push('Evidence is required and must be a non-empty string');
  }

  // Validate relationship type
  const validTypes = ['direct', 'indirect', 'contributory'];
  if (!validTypes.includes(relationship.relationship_type)) {
    errors.push(`Relationship type must be one of: ${validTypes.join(', ')}`);
  }

  // The evidence length limit, here so that every door that makes a link from
  // new text (the routes, batch, the stream, the CLI and MCP, ingestion,
  // generation) applies it (#86); not to text a graph already held.
  if (!options.storedText)
    errors.push(...overTextLimits(relationship as unknown as Record<string, unknown>, ['evidence']));

  return errors;
}

/** What a link from an event to itself is refused with. */
const SELF_LINK = 'An event cannot be causally related to itself';

/** The refusal of a link that would close a loop of links among events at one moment. */
function cycleError(cause: Event, effect: Event): CausalParadoxError {
  return new CausalParadoxError(
    `Causal cycle detected: "${shortName(effect.description)}" already leads to "${shortName(cause.description)}", so "${shortName(cause.description)}" cannot also be its cause`,
    cause.id,
    effect.id,
    cause.timestamp,
    effect.timestamp
  );
}

/**
 * Cypher for "this edge is the link `$linkId`": the edge's stored id, or, for an
 * edge that has none yet, the `cause->effect` name older versions gave it.
 */
const LINK_ID_CONDITION = "(r.id = $linkId OR (r.id IS NULL AND cause.id + '->' + effect.id = $linkId))";

export class CausalService {
  private cacheManager = getCacheManager();
  private cacheInvalidationService = new CacheInvalidationService();
  private readonly graphStore?: LocalGraphStore;
  private readonly graphId?: string;
  private readonly calendarOf?: CausalServiceOptions['calendarOf'];

  constructor(options: CausalServiceOptions = {}) {
    this.graphStore = options.graphStore;
    this.graphId = options.graphId;
    this.calendarOf = options.calendarOf;
  }

  /** The execution mode, resolved on first use. See `isLocalExecution`. */
  private localExecution: boolean | undefined;

  /**
   * `getDatabaseManager()` is declared to return `DatabaseManager`, but when local
   * execution is enabled the singleton it holds is a `LocalDatabaseManager`
   * (see `initializeDatabaseManager`). This widens the type to the union the
   * singleton can actually hold, so callers can narrow it with a real runtime
   * check instead of an unchecked assertion. (Widening has to happen in a return
   * position: annotating a `const` does not widen the initializer's flow type.)
   */
  private getDatabaseManagerOrThrow(): DatabaseManager | LocalDatabaseManager {
    return getDatabaseManager();
  }

  /**
   * Resolve the LocalGraphStore for local-execution mode.
   *
   * A graph-scoped service returns the store it was constructed with; an
   * unscoped service keeps resolving the process singleton.
   */
  private getLocalGraphStore(): LocalGraphStore {
    if (this.graphStore) {
      return this.graphStore;
    }
    const dbManager = this.getDatabaseManagerOrThrow();
    if (!(dbManager instanceof LocalDatabaseManager)) {
      throw new DatabaseError(
        'Local execution is enabled but the database manager is not a LocalDatabaseManager',
        'getLocalGraphStore'
      );
    }
    return dbManager.getGraphStore();
  }

  /**
   * Resolve a session over the same store the service reads and writes through.
   *
   * The path and cycle queries are expressed in Cypher and run over whichever
   * store is in scope. A graph-bound service must not borrow the process
   * singleton's session: in local mode that session wraps the legacy global
   * store, so the query would read another graph's relationships.
   */
  private getSession(): CausalSession {
    // Only in local execution: in cloud mode the routes hand in the
    // graph-context store as an empty placeholder, and running the chain and
    // cycle queries on it answered every cloud request with nothing (#79).
    if (this.graphStore && this.isLocalExecution()) {
      return new LocalSession(this.graphStore);
    }
    return getDatabaseManager().getNeo4jSession();
  }

  /**
   * Namespace a cache key by graph so a cached chain or cycle set cannot be
   * served to a different graph. The graph id is appended (not prefixed) so the
   * existing `causal:*` invalidation patterns still match.
   */
  private scopedCacheKey(key: string): string {
    return this.graphId ? `${key}:graph:${this.graphId}` : key;
  }

  /**
   * The graph a cloud query has to name to stay inside this service's graph.
   *
   * Empty for a service in local execution: the store *is* one graph there, so
   * its nodes carry no graph property and a graph filter would match nothing.
   * Empty too for the process-wide unscoped service, which keeps the
   * whole-database view it had before #59.
   *
   * The cloud/local question is decided by configuration, **not** by whether a
   * store was handed in. The HTTP routes always build their service with the
   * container's graph-context store -- in cloud mode that store is an empty
   * placeholder -- so keying off `graphStore` made every causal route emit
   * unfiltered Cypher in cloud mode and write edges with no graph id.
   */
  private cloudGraphId(): string | undefined {
    if (this.isLocalExecution()) return undefined;
    return this.graphId;
  }

  /**
   * Whether this process stores graphs in the local JSON store.
   *
   * Read once, at construction: it is fixed for the life of the process, and
   * consulting `loadConfig()` on every query would be both slower and a second
   * source of truth.
   */
  private isLocalExecution(): boolean {
    if (this.localExecution === undefined) {
      this.localExecution = loadConfig().localExecution.enabled;
    }
    return this.localExecution;
  }

  /**
   * Create a causal link between two events: validates the relationship and
   * prevents temporal paradoxes.
   *
   * @param options `storedText` for a link that carries text a graph already
   * held (an import, a repair); `id`, the id to give the link, for an importer
   * that keeps a document's: the caller makes sure the graph has no link by
   * that id. Left out, the link gets a fresh one.
   */
  async createCausalLink(
    cause: Event,
    effect: Event,
    relationship: CausalRelationship,
    options: LinkTextOptions & { id?: string } = {}
  ): Promise<StoredCausalRelationship> {
    const { id } = options;
    // Validate the causal relationship
    const validation = this.validateCausalRelationship(cause, effect, relationship, options);
    if (!validation.isValid) {
      throw new ValidationError(
        `Causal relationship validation failed: ${validation.errors.join(', ')}`,
        'causalRelationship',
        relationship,
        validation.errors
      );
    }

    // Check for temporal paradox
    this.preventTemporalParadox(cause, effect, await this.momentsOf(cause, effect));

    // The project's rule lets a cause and an effect share a moment, so the
    // ordering check on its own no longer keeps the graph acyclic. It still
    // does for everything but one case: every other link moves forward in
    // time, and a path that came back would have to move backwards. A link
    // between two events at the same moment is the one that can close a
    // cycle, so that is the case that has to be checked.
    //
    // This is a guard, not a guarantee: an event that is re-timed after its
    // link was made, a graph that came in through the importer, or two
    // requests at the same moment can still leave a cycle behind. The
    // validator and the merge are the backstop -- they report the cycles
    // they find.
    //
    // The walk reads this graph's relationships and nothing else: in cloud mode
    // the query names the graph (before #59 it read every relationship in the
    // database on each same-moment link), and in local mode the store is already
    // one graph.
    if (isSimultaneous(cause.timestamp, effect.timestamp)) {
      const cycle = await this.findPathBetween(effect.id, cause.id);
      if (cycle) throw cycleError(cause, effect);
    }

    // Create the relationship in the database
    const storedRelationship = await this.storeCausalRelationship(cause.id, effect.id, relationship, id);

    // Invalidate related cache entries
    await this.cacheInvalidationService.invalidateCausalCache();

    return storedRelationship;
  }

  /**
   * What {@link createCausalLink} would refuse a link between two stored
   * events for, beyond its own fields: an event linked to itself, a cause
   * after its effect, or a loop among events at one moment. For the routes
   * that check a link before it is written, so they answer as the write would.
   */
  async linkProblems(cause: Event, effect: Event): Promise<string[]> {
    if (cause.id === effect.id) return [SELF_LINK];
    try {
      this.preventTemporalParadox(cause, effect, await this.momentsOf(cause, effect));
    } catch (error) {
      if (error instanceof CausalParadoxError) return [error.message];
      throw error;
    }
    if (!isSimultaneous(cause.timestamp, effect.timestamp)) return [];
    const cycle = await this.findPathBetween(effect.id, cause.id);
    return cycle ? [cycleError(cause, effect).message] : [];
  }

  /**
   * The events on a path from one event to another, or null when there is
   * no such path.
   *
   * The relationships are read in full, which is enough: the check only
   * runs for a link between two events at the same moment, and it is the
   * only way a cycle can be closed under the project's rule.
   */
  private async findPathBetween(fromEventId: string, toEventId: string): Promise<string[] | null> {
    const relationships = await this.getAllRelationships();

    const adjacency = new Map<string, string[]>();
    for (const relationship of relationships) {
      const targets = adjacency.get(relationship.cause_event_id) ?? [];
      targets.push(relationship.effect_event_id);
      adjacency.set(relationship.cause_event_id, targets);
    }

    // The walk keeps its own stack rather than recursing: a chain of
    // thousands of events would overflow the call stack, and the check runs
    // on every same-moment link.
    const visited = new Set<string>([fromEventId]);
    const path: string[] = [fromEventId];
    const stack: Array<{ id: string; next: number }> = [{ id: fromEventId, next: 0 }];

    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;

      if (frame.id === toEventId) {
        return path;
      }

      const targets = adjacency.get(frame.id) ?? [];
      if (frame.next >= targets.length) {
        stack.pop();
        path.pop();
        continue;
      }

      const nextId = targets[frame.next]!;
      frame.next += 1;
      if (visited.has(nextId)) continue;

      visited.add(nextId);
      path.push(nextId);
      stack.push({ id: nextId, next: 0 });
    }

    return null;
  }

  /** The local link between two events: the one named, or the oldest. Not found when none. */
  private async findLocalLink(
    graphStore: LocalGraphStore,
    causeEventId: string,
    effectEventId: string,
    linkId?: string
  ): Promise<GraphRelationship> {
    const found =
      linkId === undefined
        ? await graphStore.findRelationshipByNodes(causeEventId, effectEventId, 'CAUSES')
        : ((await graphStore.findRelationshipsByType('CAUSES')).find(
            (rel) => rel.id === linkId && rel.startNodeId === causeEventId && rel.endNodeId === effectEventId
          ) ?? null);
    if (!found) {
      throw new NotFoundError(
        linkId === undefined
          ? `Causal relationship from ${causeEventId} to ${effectEventId} not found`
          : `Causal relationship ${linkId} from ${causeEventId} to ${effectEventId} not found`,
        'CausalRelationship',
        linkId ?? `${causeEventId}->${effectEventId}`
      );
    }
    return found;
  }

  /**
   * Delete exactly one link: the one `createCausalLink` (or `restoreCausalLink`)
   * returned. Undoing a write must use this, never `deleteCausalLink`, which
   * names a link by its two events: a pair can have more than one link, and
   * an undo by pair would delete the user's own earlier link.
   *
   * Both modes delete the edge that carries the link's own id (the local edge
   * id, or the `id` property of the Neo4j edge), inside this graph.
   */
  async deleteCausalLinkById(
    link: Pick<StoredCausalRelationship, 'id' | 'cause_event_id' | 'effect_event_id'>
  ): Promise<void> {
    const notFound = (): NotFoundError =>
      new NotFoundError(`Causal relationship ${link.id} not found`, 'CausalRelationship', link.id);

    if (loadConfig().localExecution.enabled) {
      const graphStore = this.getLocalGraphStore();
      if (!(await graphStore.deleteRelationship(link.id))) throw notFound();
      await this.cacheInvalidationService.invalidateCausalCache();
      return;
    }

    const session = getDatabaseManager().getNeo4jSession();
    const graphId = this.cloudGraphId();
    const parameters: Record<string, unknown> = {
      linkId: link.id,
      causeEventId: link.cause_event_id,
      effectEventId: link.effect_event_id,
    };
    const conditions: string[] = [LINK_ID_CONDITION, 'cause.id = $causeEventId', 'effect.id = $effectEventId'];
    // The endpoints too: an event id is only unique within a graph, so a bare `cause.id`
    // would also name the same-id event of another graph (#35).
    addGraphCondition(conditions, 'cause', graphId, parameters);
    addGraphCondition(conditions, 'effect', graphId, parameters);
    addGraphCondition(conditions, 'r', graphId, parameters);
    let deleted = 0;
    try {
      const result = await session.run(
        `
          MATCH (cause:Event)-[r:CAUSES]->(effect:Event)
          ${whereClause(conditions)}
          DELETE r
          RETURN count(r) as deletedCount
        `,
        parameters
      );
      const count = result.records[0]?.get('deletedCount');
      deleted = typeof count?.toNumber === 'function' ? count.toNumber() : Number(count ?? 0);
    } catch (error) {
      rethrowCancellation(error);
      throw new DatabaseError('Failed to delete causal relationship', 'deleteCausalLinkById', error as Error);
    } finally {
      await session.close();
    }
    if (deleted === 0) throw notFound();
    await this.cacheInvalidationService.invalidateCausalCache();
  }

  /**
   * Delete a causal link between two events.
   *
   * A pair can hold several links. By default the oldest goes; with `linkId`
   * exactly that link goes (and it must be a link between these two events in
   * this graph, or it is not found).
   */
  async deleteCausalLink(causeEventId: string, effectEventId: string, linkId?: string): Promise<string> {
    const config = loadConfig();

    if (config.localExecution.enabled) {
      // Local mode: use LocalGraphStore
      const graphStore = this.getLocalGraphStore();

      const relationship = await this.findLocalLink(graphStore, causeEventId, effectEventId, linkId);

      await graphStore.deleteRelationship(relationship.id);

      // Invalidate related cache entries
      await this.cacheInvalidationService.invalidateCausalCache();

      return relationship.id;
    } else {
      // Cloud mode: use Neo4j
      const session = getDatabaseManager().getNeo4jSession();
      const graphId = this.cloudGraphId();
      const parameters: Record<string, unknown> = { causeEventId, effectEventId };
      const conditions: string[] = ['cause.id = $causeEventId', 'effect.id = $effectEventId'];
      if (linkId !== undefined) {
        conditions.push(LINK_ID_CONDITION);
        parameters.linkId = linkId;
      }
      // Both endpoints and the edge have to belong to this graph, or a
      // scoped service could delete another graph's link.
      addGraphCondition(conditions, 'cause', graphId, parameters);
      addGraphCondition(conditions, 'effect', graphId, parameters);
      addGraphCondition(conditions, 'r', graphId, parameters);

      try {
        // One link (the oldest of the pair unless one is named), as the local
        // store does: a pair can hold several, each with its own id, and
        // deleting all of them would delete links the caller did not name.
        const query = `
          MATCH (cause:Event)-[r:CAUSES]->(effect:Event)
          ${whereClause(conditions)}
          WITH r, cause, effect ORDER BY r.created_at, r.id LIMIT 1
          WITH r, coalesce(r.id, cause.id + '->' + effect.id) AS deletedId
          DELETE r
          RETURN deletedId
        `;

        const result = await session.run(query, parameters);
        const deletedId = result.records[0]?.get('deletedId');

        if (typeof deletedId !== 'string') {
          throw new NotFoundError(
            `Causal relationship from ${causeEventId} to ${effectEventId} not found`,
            'CausalRelationship',
            `${causeEventId}->${effectEventId}`
          );
        }
        // Invalidate related cache entries
        await this.cacheInvalidationService.invalidateCausalCache();
        return deletedId;
      } catch (error) {
        rethrowCancellation(error);
        if (error instanceof NotFoundError) {
          throw error;
        }
        throw new DatabaseError('Failed to delete causal relationship', 'deleteCausalLink', error as Error);
      } finally {
        await session.close();
      }
    }
  }

  /**
   * Update a causal link between two events
   */
  async updateCausalLink(
    causeEventId: string,
    effectEventId: string,
    updates: Partial<CausalRelationship>,
    /** Update exactly this link of the pair (default: the oldest). */
    linkId?: string
  ): Promise<StoredCausalRelationship> {
    // Validate update values
    if (updates.weight !== undefined && !isScore(updates.weight)) {
      throw new ValidationError('Weight must be a number between 0.0 and 1.0', 'weight', updates.weight);
    }
    if (updates.confidence !== undefined && !isScore(updates.confidence)) {
      throw new ValidationError('Confidence must be a number between 0.0 and 1.0', 'confidence', updates.confidence);
    }
    if (
      updates.relationship_type !== undefined &&
      !['direct', 'indirect', 'contributory'].includes(updates.relationship_type)
    ) {
      throw new ValidationError(
        'Relationship type must be direct, indirect, or contributory',
        'relationship_type',
        updates.relationship_type
      );
    }

    // Evidence can be changed but never taken away: a link always says why.
    if (
      updates.evidence !== undefined &&
      (typeof updates.evidence !== 'string' || updates.evidence.trim().length === 0)
    ) {
      throw new ValidationError('Evidence is required and must be a non-empty string', 'evidence', updates.evidence);
    }
    const overLimit = overTextLimits(updates as Record<string, unknown>, ['evidence']);
    if (overLimit.length > 0) {
      throw new ValidationError(overLimit.join('; '), 'evidence');
    }

    const config = loadConfig();
    let updatedRelationship: StoredCausalRelationship;

    if (config.localExecution.enabled) {
      // Local mode: use LocalGraphStore
      const graphStore = this.getLocalGraphStore();

      const relationship = await this.findLocalLink(graphStore, causeEventId, effectEventId, linkId);

      const updateProps: RelationshipUpdateProperties = {};
      if (updates.weight !== undefined) updateProps.weight = updates.weight;
      if (updates.confidence !== undefined) updateProps.confidence = updates.confidence;
      if (updates.evidence !== undefined) updateProps.evidence = updates.evidence;
      if (updates.relationship_type !== undefined) updateProps.relationship_type = updates.relationship_type;
      updateProps.updated_at = new Date().toISOString();

      const updated = await graphStore.updateRelationship(relationship.id, updateProps);

      const properties = updated ? updated.properties : relationship.properties;
      updatedRelationship = {
        id: relationship.id,
        cause_event_id: causeEventId,
        effect_event_id: effectEventId,
        weight: readNumberProperty(properties, 'weight', updates.weight ?? 0),
        evidence: readStringProperty(properties, 'evidence', updates.evidence ?? ''),
        confidence: readNumberProperty(properties, 'confidence', updates.confidence ?? 0),
        relationship_type: readRelationshipTypeProperty(properties, updates.relationship_type ?? 'direct'),
      };
    } else {
      // Cloud mode: use Neo4j
      const session = getDatabaseManager().getNeo4jSession();
      const graphId = this.cloudGraphId();

      try {
        // Build SET clauses dynamically
        const setClauses: string[] = [];
        const params: RelationshipQueryParams = { causeEventId, effectEventId };
        const conditions: string[] = ['cause.id = $causeEventId', 'effect.id = $effectEventId'];
        // Updating another graph's edge is a write across the boundary; the
        // endpoints and the edge are all pinned to this graph.
        addGraphCondition(conditions, 'cause', graphId, params);
        addGraphCondition(conditions, 'effect', graphId, params);
        addGraphCondition(conditions, 'r', graphId, params);
        if (linkId !== undefined) {
          conditions.push(LINK_ID_CONDITION);
          params.linkId = linkId;
        }

        if (updates.weight !== undefined) {
          setClauses.push('r.weight = $weight');
          params.weight = updates.weight;
        }
        if (updates.confidence !== undefined) {
          setClauses.push('r.confidence = $confidence');
          params.confidence = updates.confidence;
        }
        if (updates.evidence !== undefined) {
          setClauses.push('r.evidence = $evidence');
          params.evidence = updates.evidence;
        }
        if (updates.relationship_type !== undefined) {
          setClauses.push('r.relationship_type = $relationshipType');
          params.relationshipType = updates.relationship_type;
        }
        setClauses.push('r.updated_at = datetime()');

        // One link, the oldest of the pair unless one is named, as the local store updates.
        const query = `
          MATCH (cause:Event)-[r:CAUSES]->(effect:Event)
          ${whereClause(conditions)}
          WITH r ORDER BY r.created_at, r.id LIMIT 1
          SET ${setClauses.join(', ')}
          RETURN r
        `;

        const result = await session.run(query, params);

        if (result.records.length === 0) {
          throw new NotFoundError(
            `Causal relationship from ${causeEventId} to ${effectEventId} not found`,
            'CausalRelationship',
            `${causeEventId}->${effectEventId}`
          );
        }

        const rel = result.records[0].get('r');
        updatedRelationship = {
          id: typeof rel.properties.id === 'string' ? rel.properties.id : `${causeEventId}->${effectEventId}`,
          cause_event_id: causeEventId,
          effect_event_id: effectEventId,
          weight: rel.properties.weight,
          evidence: rel.properties.evidence,
          confidence: rel.properties.confidence,
          relationship_type: rel.properties.relationship_type,
        };
      } catch (error) {
        rethrowCancellation(error);
        if (error instanceof NotFoundError || error instanceof ValidationError) {
          throw error;
        }
        throw new DatabaseError('Failed to update causal relationship', 'updateCausalLink', error as Error);
      } finally {
        await session.close();
      }
    }

    // Invalidate related cache entries
    await this.cacheInvalidationService.invalidateCausalCache();

    return updatedRelationship;
  }

  /**
   * Get all causal relationships in the system
   */
  async getAllRelationships(): Promise<
    Array<{
      id: string;
      cause_event_id: string;
      effect_event_id: string;
      weight: number;
      confidence: number;
      evidence: string;
      relationship_type: string;
    }>
  > {
    const config = loadConfig();

    if (config.localExecution.enabled) {
      // Local mode: use LocalGraphStore
      const graphStore = this.getLocalGraphStore();

      const relationships = await graphStore.findRelationshipsByType('CAUSES');
      return relationships.map((rel) => ({
        id: rel.id,
        cause_event_id: rel.startNodeId,
        effect_event_id: rel.endNodeId,
        weight: readNumberProperty(rel.properties, 'weight', 0.5),
        confidence: readNumberProperty(rel.properties, 'confidence', 0.7),
        evidence: readStringProperty(rel.properties, 'evidence', ''),
        relationship_type: readStringProperty(rel.properties, 'relationship_type', 'direct'),
      }));
    } else {
      // Cloud mode: use Neo4j
      const session = getDatabaseManager().getNeo4jSession();
      const graphId = this.cloudGraphId();
      const parameters: Record<string, unknown> = {};
      const conditions: string[] = [];
      // The relationships of one graph, and only those: before #59 this read
      // every CAUSES edge in the database, which is what made the cycle check
      // read -- and report -- another graph's data.
      addGraphCondition(conditions, 'r', graphId, parameters);

      try {
        const query = `
          MATCH (cause:Event)-[r:CAUSES]->(effect:Event)
          ${whereClause(conditions)}
          RETURN r.id as id, cause.id as cause_event_id, effect.id as effect_event_id,
                 r.weight as weight, r.confidence as confidence,
                 r.evidence as evidence, r.relationship_type as relationship_type
        `;

        const result = await session.run(query, parameters);

        return result.records.map((record) => ({
          // The link's own id, stored on the edge. An edge that predates ids and
          // has not been through the startup migration yet is named as older
          // versions named it; reading never writes.
          id:
            typeof record.get('id') === 'string'
              ? (record.get('id') as string)
              : `${record.get('cause_event_id')}->${record.get('effect_event_id')}`,
          cause_event_id: record.get('cause_event_id'),
          effect_event_id: record.get('effect_event_id'),
          weight: record.get('weight') ?? 0.5,
          confidence: record.get('confidence') ?? 0.7,
          evidence: record.get('evidence') || '',
          relationship_type: record.get('relationship_type') || 'direct',
        }));
      } catch (error) {
        rethrowCancellation(error);
        throw new DatabaseError('Failed to get causal relationships', 'getAllRelationships', error as Error);
      } finally {
        await session.close();
      }
    }
  }

  /**
   * Find causal chain starting from an event with configurable depth traversal and caching
   */
  async findCausalChain(startEvent: Event, maxDepth: number): Promise<CausalPath[]> {
    return (await this.findCausalChainBounded(startEvent, maxDepth)).paths;
  }

  /**
   * {@link findCausalChain}, and whether the paths are all of them: a walk
   * stops at its bounds (`causalWalks`), in local mode and in cloud mode
   * alike, and `complete` is then false. Only a complete answer of a modest
   * size is cached.
   */
  async findCausalChainBounded(
    startEvent: Event,
    maxDepth: number
  ): Promise<{ paths: CausalPath[]; complete: boolean }> {
    if (maxDepth <= 0) {
      throw new ValidationError('Max depth must be greater than 0', 'maxDepth', maxDepth);
    }

    const cacheKey = this.scopedCacheKey(CacheKeyGenerator.causalChain(startEvent.id, maxDepth));

    // Try to get from cache first
    const cachedResult = await this.cacheManager.get<CausalPath[]>(cacheKey);
    if (cachedResult) {
      return { paths: cachedResult, complete: true };
    }

    // The local store cannot run variable-length Cypher, so local mode walks
    // the graph's links itself, with the query's semantics (#79).
    if (this.isLocalExecution()) {
      const links = await this.linksBetweenEvents();
      const walked = walkCausalChains(startEvent.id, maxDepth, links);
      const paths: CausalPath[] = walked.results.map((path) => {
        const weights = path.links.map((link) => link.weight);
        return {
          events: path.events,
          total_strength: this.calculatePathStrength(weights),
          relationship_weights: weights,
          relationships: path.links.map((link) => ({
            weight: link.weight,
            evidence: link.evidence,
            confidence: link.confidence,
            relationship_type: link.relationship_type,
          })),
          depth: path.links.length,
        };
      });
      return this.cacheWalk(cacheKey, { paths, complete: walked.complete }, paths, (path) => path.depth, 'chain');
    }

    const session = this.getSession();
    const graphId = this.cloudGraphId();

    try {
      const parameters: GraphParameters = { startEventId: startEvent.id };
      if (graphId !== undefined) {
        parameters.graphId = graphId;
      }
      // Every hop, and the node at each end of the chain, is pinned to this
      // graph, so a chain cannot run through another graph's events.
      const startPattern =
        graphId === undefined
          ? '(start:Event {id: $startEventId})'
          : '(start:Event {id: $startEventId, graphId: $graphId})';
      const endPattern = graphId === undefined ? '(end:Event)' : '(end:Event {graphId: $graphId})';

      const query = `
        MATCH path = ${startPattern}-${causalRelationshipPattern(graphId, `1..${maxDepth}`)}->${endPattern}
        WITH path, relationships(path) as rels, nodes(path) as events
        RETURN 
          [event in events | event.id] as eventIds,
          [rel in rels | rel.weight] as weights,
          [rel in rels | {
            weight: rel.weight,
            evidence: rel.evidence,
            confidence: rel.confidence,
            relationship_type: rel.relationship_type
          }] as relationships,
          length(path) as depth
        ORDER BY length(path), reduce(s = 0, rel in rels | s + rel.weight) DESC
        LIMIT ${MAX_CAUSAL_WALK_RESULTS + 1}
      `;

      const result = await session.run(query, parameters);

      const rows: CausalPath[] = result.records.map((record) => {
        const eventIds = record.get('eventIds') as string[];
        const weights = record.get('weights') as number[];
        const depth = record.get('depth') as number;
        const relationshipData = record.get('relationships') as Array<{
          weight: number;
          evidence: string;
          confidence: number;
          relationship_type: string;
        }>;

        const totalStrength = this.calculatePathStrength(weights);

        return {
          events: eventIds,
          total_strength: totalStrength,
          relationship_weights: weights,
          // The query reads these already; they are what lets a client filter
          // a path by confidence or relationship type.
          relationships: (relationshipData || []).map((rel) => ({
            weight: rel.weight,
            evidence: rel.evidence ?? '',
            confidence: rel.confidence,
            relationship_type: rel.relationship_type,
          })),
          depth: depth,
        };
      });

      // Bounded as the local walk is: one row past the limit says there are more.
      const bounded = withinBounds(rows, (path) => path.relationships?.length ?? path.relationship_weights.length);
      return this.cacheWalk(
        cacheKey,
        { paths: bounded.results, complete: bounded.complete },
        bounded.results,
        (path) => path.relationships?.length ?? path.relationship_weights.length,
        'chain'
      );
    } catch (error) {
      rethrowCancellation(error);
      throw new DatabaseError('Failed to find causal chains', 'findCausalChain', error as Error);
    } finally {
      await session.close();
    }
  }

  /**
   * The events within `depth` links of `focus` (events of this graph), at
   * most `limit`, with the links between them and what each has outside
   * (see `causalNeighbourhood`).
   */
  async neighbourhood(focus: readonly string[], depth: number, limit: number): Promise<CausalGraphPart> {
    return causalNeighbourhood(await this.neighbourhoodSource(), focus, depth, limit);
  }

  /** The `limit` most linked of this graph's `totalEvents` events, with the links between them. */
  async overview(limit: number, totalEvents: number): Promise<CausalGraphPart> {
    return causalOverview(await this.neighbourhoodSource(), limit, totalEvents);
  }

  /** How many links this graph holds between two of its events. */
  async countLinks(): Promise<number> {
    if (this.isLocalExecution()) return (await this.linksBetweenEvents()).length;
    const graphId = this.cloudGraphId();
    const parameters: GraphParameters = {};
    const node = graphNodeMap(parameters, graphId);
    // `cause.id IS NOT NULL` (every event has one) seeks the `(graphId, id)`
    // index. The hint pins it: unhinted, the planner may read every graph's
    // links by the relationship `graphId` index and filter them.
    const seek = graphId === undefined ? '' : ' USING INDEX SEEK cause:Event(graphId, id) WHERE cause.id IS NOT NULL';
    const session = getDatabaseManager().getNeo4jSession();
    try {
      const result = await session.run(
        `MATCH (cause:Event${node})-[r:CAUSES${node}]->(effect:Event${node})${seek} RETURN count(r) AS total`,
        parameters
      );
      return readCountValue(result.records[0]?.get('total'));
    } catch (error) {
      rethrowCancellation(error);
      throw new DatabaseError('Failed to count causal links', 'countLinks', error as Error);
    } finally {
      await session.close();
    }
  }

  /**
   * How the neighbourhood walk reads this graph: its links in memory in local
   * mode; in cloud mode one bounded query a step, each starting from a seek of
   * the `(graphId, id)` index (or, for the overview, `(graphId, timestamp)`).
   */
  private async neighbourhoodSource(): Promise<NeighbourhoodSource> {
    if (this.isLocalExecution()) {
      const times = new Map<string, Date | null>();
      const links = await this.linksBetweenEvents(times);
      const axis = new Map<string, bigint | null>();
      for (const [id, time] of times) axis.set(id, time === null ? null : toAxisTime(time));
      return inMemoryNeighbourhoodSource(links, axis);
    }

    const graphId = this.cloudGraphId();
    const run = async (query: string, parameters: GraphParameters, operation: string) => {
      const session = getDatabaseManager().getNeo4jSession();
      try {
        return await session.run(query, parameters);
      } catch (error) {
        rethrowCancellation(error);
        throw new DatabaseError(`Failed to read the causal graph (${operation})`, operation, error as Error);
      } finally {
        await session.close();
      }
    };
    const scoped = (extra: Record<string, unknown>) => {
      const parameters: GraphParameters = extra as GraphParameters;
      return { parameters, node: graphNodeMap(parameters, graphId) };
    };
    // Every query starts from a seek of a graph-scoped event index, named by a
    // hint. Unhinted, the planner may read every graph's links by the
    // relationship `graphId` index (it does while that index's statistics
    // are older than its links), which on a large database is the cost a hop
    // must not have. `SEEK` also rules out a scan of the hinted index.
    const seekBy = (alias: string, property: 'id' | 'timestamp') =>
      graphId === undefined ? '' : ` USING INDEX SEEK ${alias}:Event(graphId, ${property})`;
    const byId = (alias: string) => seekBy(alias, 'id');

    return {
      async neighbours(frontier, known, max) {
        if (frontier.length === 0 || max <= 0) return [];
        const { parameters, node } = scoped({ frontier: [...frontier], known: [...known], max: int(max) });
        const result = await run(
          `MATCH (e:Event${node})${byId('e')} WHERE e.id IN $frontier
           MATCH (e)-[r:CAUSES${node}]-(n:Event${node})
           WHERE NOT n.id IN $known
           WITH n.id AS id, max(coalesce(r.weight, 0.5)) AS weight
           RETURN id, weight
           ORDER BY weight DESC, id ASC
           LIMIT $max`,
          parameters,
          'neighbours'
        );
        return result.records.map((record) => ({
          id: String(record.get('id')),
          weight: typeof record.get('weight') === 'number' ? (record.get('weight') as number) : 0.5,
        }));
      },
      async mostLinked(max) {
        const { parameters, node } = scoped({ max: int(max) });
        // Both ends are hinted. The `OPTIONAL MATCH` is planned apart from the
        // first: with only `e` hinted, it may read every graph's links by the
        // relationship index and keep those that touch `e`. Hinting `n` too
        // reads this graph's events once, expands their links and joins them to `e`.
        const scopedSeek = (alias: string, property: 'id' | 'timestamp') =>
          graphId === undefined ? '' : `${seekBy(alias, property)} WHERE ${alias}.${property} IS NOT NULL`;
        const result = await run(
          `MATCH (e:Event${node})${scopedSeek('e', 'timestamp')}
           OPTIONAL MATCH (e)-[r:CAUSES${node}]-(n:Event${node})${scopedSeek('n', 'id')}
           WITH e, count(r) AS degree
           RETURN e.id AS id
           ORDER BY degree DESC, e.timestamp ASC, e.id ASC
           LIMIT $max`,
          parameters,
          'mostLinked'
        );
        return result.records.map((record) => String(record.get('id')));
      },
      async linksAmong(ids) {
        if (ids.length === 0) return [];
        const { parameters, node } = scoped({ ids: [...ids] });
        const result = await run(
          `MATCH (cause:Event${node})${byId('cause')} WHERE cause.id IN $ids
           MATCH (cause)-[r:CAUSES${node}]->(effect:Event${node})
           WHERE effect.id IN $ids
           RETURN r.id AS id, cause.id AS cause_event_id, effect.id AS effect_event_id,
                  r.weight AS weight, r.confidence AS confidence,
                  r.evidence AS evidence, r.relationship_type AS relationship_type`,
          parameters,
          'linksAmong'
        );
        return result.records.map((record) => ({
          // As `getAllRelationships` names a link from before ids.
          id:
            typeof record.get('id') === 'string'
              ? (record.get('id') as string)
              : `${record.get('cause_event_id')}->${record.get('effect_event_id')}`,
          cause_event_id: String(record.get('cause_event_id')),
          effect_event_id: String(record.get('effect_event_id')),
          weight: (record.get('weight') as number | null) ?? 0.5,
          confidence: (record.get('confidence') as number | null) ?? 0.7,
          evidence: (record.get('evidence') as string | null) || '',
          relationship_type: (record.get('relationship_type') as string | null) || 'direct',
        }));
      },
      async linksOut(ids) {
        if (ids.length === 0) return new Map();
        const { parameters, node } = scoped({ ids: [...ids] });
        const result = await run(
          `MATCH (e:Event${node})${byId('e')} WHERE e.id IN $ids
           MATCH (e)-[r:CAUSES${node}]-(n:Event${node})
           WHERE NOT n.id IN $ids
           RETURN e.id AS id, count(r) AS out`,
          parameters,
          'linksOut'
        );
        return new Map(result.records.map((record) => [String(record.get('id')), readCountValue(record.get('out'))]));
      },
    };
  }

  /**
   * Calculate the strength of a causal path based on relationship weights
   */
  calculateCausalStrength(path: CausalPath): number {
    if (!path.relationship_weights || path.relationship_weights.length === 0) {
      return 0;
    }

    return this.calculatePathStrength(path.relationship_weights);
  }

  /**
   * Detect causal cycles that would create temporal paradoxes with caching
   */
  async detectCausalCycles(): Promise<CausalCycle[]> {
    return (await this.detectCausalCyclesBounded()).cycles;
  }

  /**
   * {@link detectCausalCycles}, and whether the cycles are all of them: the
   * walk is bounded in cycles, in hops, in a cycle's length
   * ({@link MAX_CYCLE_LENGTH}, in both modes) and in steps, and `complete` is
   * false when a bound stopped it. Only a complete answer of a modest size is
   * cached.
   */
  async detectCausalCyclesBounded(): Promise<{ cycles: CausalCycle[]; complete: boolean }> {
    const cacheKey = this.scopedCacheKey(CacheKeyGenerator.causalCycles());

    // Try to get from cache first
    const cachedResult = await this.cacheManager.get<CausalCycle[]>(cacheKey);
    if (cachedResult) {
      return { cycles: cachedResult, complete: true };
    }

    // Local mode walks the links itself (#79): see `causalWalks`.
    if (this.isLocalExecution()) {
      const times = new Map<string, Date | null>();
      const links = await this.linksBetweenEvents(times);
      const timeOf = (eventId: string): Date | null => times.get(eventId) ?? null;
      const walked = findCausalCycles(links, timeOf);
      return this.cacheWalk(
        cacheKey,
        { cycles: walked.results, complete: walked.complete },
        walked.results,
        (cycle) => cycle.relationships.length,
        'cycle',
        60000
      );
    }

    const session = this.getSession();
    const graphId = this.cloudGraphId();

    try {
      const parameters: GraphParameters = {};
      if (graphId !== undefined) {
        parameters.graphId = graphId;
      }
      // A cycle in another graph is not this graph's cycle, and (before #59)
      // reading it was an entire-database scan on every request. Both the start
      // node and every hop are pinned here.
      const cycleStart = graphId === undefined ? '(start:Event)' : '(start:Event {graphId: $graphId})';

      // A cycle needs a hop that does not move forward in time. A hop
      // between two events at the same moment is such a hop, so the cycle is
      // found with ">=" -- but only a hop that really is inverted counts
      // towards the severity, because a simultaneous hop is allowed by the
      // project's rule.
      //
      // The comments are outside the query on purpose: Cypher has no `--`
      // comment syntax, and one would make Neo4j reject the whole query.
      //
      // Bounded as the local walk is: no cycle longer than MAX_CYCLE_LENGTH,
      // each cycle from its smallest event id only (so once, not once per
      // rotation), and no ORDER BY, so the LIMIT stops the match instead of
      // sorting every row first. A row past the limit says there are more.
      const query = `
        MATCH path = ${cycleStart}-${causalRelationshipPattern(graphId, `2..${MAX_CYCLE_LENGTH}`)}->(start)
        WHERE all(event IN nodes(path)[1..-1] WHERE event.id > start.id)
        WITH path, relationships(path) as rels, nodes(path) as events
        WITH events, rels,
             [event in events | event.timestamp] as timestamps,
             [event in events | event.id] as eventIds
        WHERE any(i in range(0, size(timestamps)-2) WHERE timestamps[i] >= timestamps[i+1])
        RETURN 
          eventIds,
          [rel in rels | {
            weight: rel.weight,
            evidence: rel.evidence,
            confidence: rel.confidence,
            relationship_type: rel.relationship_type
          }] as relationships,
          reduce(severity = 0, i in range(0, size(timestamps)-2) | 
            CASE WHEN timestamps[i] > timestamps[i+1] 
            THEN severity + 1 
            ELSE severity END
          ) as paradoxSeverity
        LIMIT ${CYCLE_ROW_LIMIT}
      `;

      const result = await session.run(query, parameters);

      // Each cycle comes once, from its smallest id; `canonicalCycles` drops a
      // path through one event twice and orders the rest as the local walk
      // does, so both modes give the same answer (#79).
      const cycles: CausalCycle[] = canonicalCycles(
        result.records.map((record) => {
          const eventIds = record.get('eventIds') as string[];
          const relationshipData = record.get('relationships') as StoredRelationshipProperties[];
          const paradoxSeverity = record.get('paradoxSeverity') as number;

          const relationships: CausalRelationship[] = relationshipData.map((rel) => ({
            weight: rel.weight,
            evidence: rel.evidence,
            confidence: rel.confidence,
            relationship_type: rel.relationship_type,
          }));

          return {
            events: eventIds,
            relationships: relationships,
            paradox_severity: paradoxSeverity,
          };
        })
      );

      const bounded = withinBounds(cycles, (cycle) => cycle.relationships.length);
      const complete = bounded.complete && result.records.length < CYCLE_ROW_LIMIT;
      // A shorter expiry, since cycles are critical.
      return this.cacheWalk(
        cacheKey,
        { cycles: bounded.results, complete },
        bounded.results,
        (cycle) => cycle.relationships.length,
        'cycle',
        60000
      );
    } catch (error) {
      rethrowCancellation(error);
      throw new DatabaseError('Failed to detect causal cycles', 'detectCausalCycles', error as Error);
    } finally {
      await session.close();
    }
  }

  /**
   * Cache a walk's answer and give it back. Only an answer that is all there
   * is (a partial one, cached, would be served as whole) and that is small
   * enough to keep: a cache entry is held in memory, and the local cache
   * measures it by serialising it.
   */
  private async cacheWalk<R extends { complete: boolean }, T>(
    cacheKey: string,
    answer: R,
    items: readonly T[],
    hopsOf: (item: T) => number,
    kind: 'chain' | 'cycle',
    expirationMs?: number
  ): Promise<R> {
    if (!answer.complete) {
      logger.warn(`Causal ${kind} walk stopped at its bound; the answer is partial`, {
        graphId: this.graphId,
        found: items.length,
      });
      return answer;
    }
    if (items.reduce((sum, item) => sum + hopsOf(item), 0) <= MAX_CACHED_WALK_HOPS) {
      await this.cacheManager.set(cacheKey, items, expirationMs);
    }
    return answer;
  }

  /**
   * The graph's links whose two ends are both events of this graph, as the
   * cloud queries match them (`(start:Event)-...->(end:Event)`): a link
   * left to an event the store no longer holds is not a hop. Local mode; it
   * fills `times` with each event's time when given one.
   */
  private async linksBetweenEvents(times?: Map<string, Date | null>): Promise<CausalWalkLink[]> {
    const events = new Set<string>();
    for (const node of await this.getLocalGraphStore().getNodesByLabel('Event')) {
      events.add(node.id);
      if (!times) continue;
      const value = node.properties.timestamp;
      let time: Date | null = null;
      try {
        time = value === undefined || value === null ? null : readInstantValue(value, 'timestamp');
      } catch {
        // A time that cannot be read orders nothing, as in the cloud query.
      }
      times.set(node.id, time);
    }
    return (await this.getAllRelationships()).filter(
      (link) => events.has(link.cause_event_id) && events.has(link.effect_event_id)
    );
  }

  /**
   * Refuse moving `event` to `newTimestamp` when that would put the cause of
   * one of its links after the effect (#59).
   *
   * Link creation refuses such a link; before this, changing a date afterwards
   * made one with no check at all, and the graph's own export then failed to
   * import with `CAUSAL_PARADOX`. The rule and the message are link creation's
   * (`preventTemporalParadox`). Every path that re-dates an event asks this
   * first: `PUT /api/events/:id`, the batch `update_event` and the CLI's
   * `event update`.
   *
   * Only a link the move would invert counts. One that was inverted before
   * (imported, or from before this check) is the validator's to report, and
   * refusing every move of its events would also refuse the move that
   * repairs it.
   */
  async assertRetimingKeepsCausalOrder(
    event: Event,
    newTimestamp: Date,
    /** The event's metadata with its new date, for how the refusal writes it ("300 AR"). */
    newMetadata?: Record<string, unknown>
  ): Promise<void> {
    await this.assertRedatingKeepsCausalOrder(
      new Map([[event.id, newTimestamp]]),
      new Map(newMetadata ? [[event.id, newMetadata]] : [])
    );
  }

  /**
   * {@link assertRetimingKeepsCausalOrder} for several events at once: the
   * stored links judged at `newTimes` for the events it names and the stored
   * dates for the rest. Each path that re-dates through the API judges one
   * event at a time, against the graph as it stands (a batch included, step
   * by step); the importers judge a document's dates together.
   */
  async assertRedatingKeepsCausalOrder(
    newTimes: ReadonlyMap<string, Date>,
    newMetadata: ReadonlyMap<string, Record<string, unknown>> = new Map()
  ): Promise<void> {
    const [first] = await this.findRedatingInversions(newTimes);
    if (first) {
      // Named by what happened; one whose date does not move keeps its precision.
      const named = async (id: string, timestamp: Date): Promise<OrderedEvent> => {
        const { description, metadata } = await this.storedNaming(id);
        return { id, timestamp, description, metadata: newTimes.has(id) ? newMetadata.get(id) : metadata };
      };
      const cause = await named(first.cause_event_id, first.causeTime);
      const effect = await named(first.effect_event_id, first.effectTime);
      this.preventTemporalParadox(cause, effect, await this.momentsOf(cause, effect));
    }
  }

  /**
   * The stored links that `newTimes` would newly put out of order, with the
   * times each would end at (see {@link assertRedatingKeepsCausalOrder}).
   */
  async findRedatingInversions(
    newTimes: ReadonlyMap<string, Date>
  ): Promise<Array<{ cause_event_id: string; effect_event_id: string; causeTime: Date; effectTime: Date }>> {
    const key = (link: CausalPair): string => `${link.cause_event_id}\u0000${link.effect_event_id}`;
    const stored = new Map<string, Date | null>();
    const links = new Map<string, CausalPair>();
    for (const eventId of newTimes.keys()) {
      for (const link of await this.linksWithTimes(eventId)) {
        stored.set(link.causeId, link.causeTime);
        stored.set(link.effectId, link.effectTime);
        // One answer per pair: every link between two events has their times.
        const pair = { cause_event_id: link.causeId, effect_event_id: link.effectId };
        links.set(key(pair), pair);
      }
    }
    const after = (id: string): Date | null => newTimes.get(id) ?? stored.get(id) ?? null;
    return newlyInvertedLinks(links.values(), (id) => stored.get(id), after).map((link) => ({
      ...link,
      causeTime: after(link.cause_event_id)!,
      effectTime: after(link.effect_event_id)!,
    }));
  }

  /** Every link to or from an event, with the times of both of its events. */
  private async linksWithTimes(eventId: string): Promise<
    Array<{
      causeId: string;
      effectId: string;
      causeTime: Date | null;
      effectTime: Date | null;
    }>
  > {
    const timeOf = (value: unknown): Date | null => {
      if (value === undefined || value === null) return null;
      try {
        return readInstantValue(value, 'timestamp');
      } catch {
        return null;
      }
    };

    if (this.isLocalExecution()) {
      const graphStore = this.getLocalGraphStore();
      const links = (await graphStore.findRelationshipsByType('CAUSES')).filter(
        (rel) => rel.startNodeId === eventId || rel.endNodeId === eventId
      );
      return Promise.all(
        links.map(async (rel) => ({
          causeId: rel.startNodeId,
          effectId: rel.endNodeId,
          causeTime: timeOf((await graphStore.getNode(rel.startNodeId))?.properties.timestamp),
          effectTime: timeOf((await graphStore.getNode(rel.endNodeId))?.properties.timestamp),
        }))
      );
    }

    const session = getDatabaseManager().getNeo4jSession();
    const graphId = this.cloudGraphId();
    const parameters: Record<string, unknown> = { eventId };
    const conditions: string[] = [];
    // The event, its links and the events at their other ends, all in this graph.
    addGraphCondition(conditions, 'r', graphId, parameters);
    addGraphCondition(conditions, 'other', graphId, parameters);
    try {
      const result = await session.run(
        `
          MATCH (e:Event {id: $eventId${graphPatternProperty(parameters, graphId)}})
          MATCH (e)-[r:CAUSES]-(other:Event)
          ${whereClause(conditions)}
          RETURN startNode(r).id AS causeId, endNode(r).id AS effectId,
                 startNode(r).timestamp AS causeTime, endNode(r).timestamp AS effectTime
        `,
        parameters
      );
      return result.records.map((record) => ({
        causeId: String(record.get('causeId')),
        effectId: String(record.get('effectId')),
        causeTime: timeOf(record.get('causeTime')),
        effectTime: timeOf(record.get('effectTime')),
      }));
    } catch (error) {
      rethrowCancellation(error);
      throw new DatabaseError('Failed to read the links of an event', 'linksWithTimes', error as Error);
    } finally {
      await session.close();
    }
  }

  /**
   * Validates a causal relationship between two events
   */
  private validateCausalRelationship(
    cause: Event,
    effect: Event,
    relationship: CausalRelationship,
    options: LinkTextOptions = {}
  ): CausalValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    errors.push(...validateCausalRelationshipFields(relationship, options));

    // Validate that cause and effect are different events
    if (cause.id === effect.id) {
      errors.push(SELF_LINK);
    }

    // Check for reasonable confidence-weight relationship
    if (relationship.confidence < 0.5 && relationship.weight > 0.8) {
      warnings.push('High weight with low confidence may indicate uncertain causal relationship');
    }

    return {
      isValid: errors.length === 0,
      errors,
      warnings,
    };
  }

  /**
   * Prevents temporal paradoxes by ensuring cause does not follow effect.
   *
   * A cause at the same moment as its effect is allowed: the two can be part
   * of the same occurrence. The rule lives in `@/utils/causalOrder`, which
   * every other path uses too.
   */
  private preventTemporalParadox(
    cause: Pick<Event, 'id' | 'timestamp'> & { description?: string },
    effect: Pick<Event, 'id' | 'timestamp'> & { description?: string },
    /** Each one's date as the graph names it ({@link momentsOf}); as it is typed when not given. */
    at?: { cause: string; effect: string }
  ): void {
    if (isTemporalInversion(cause.timestamp, effect.timestamp)) {
      throw new CausalParadoxError(
        `Causal paradox detected: cause event "${shortName(cause.description ?? cause.id)}" at ${at?.cause ?? namedMoment(cause.timestamp)} cannot occur after effect event "${shortName(effect.description ?? effect.id)}" at ${at?.effect ?? namedMoment(effect.timestamp)}`,
        cause.id,
        effect.id,
        cause.timestamp,
        effect.timestamp
      );
    }
  }

  /**
   * The dates of a cause after its effect as the refusal names them: in a graph
   * with world calendars, in the world's notation (docs/specs/world-calendars.md,
   * Req 18), a month or a year as one. Undefined for a pair in order: nothing is
   * refused, so the graph is not read.
   */
  private async momentsOf(
    cause: OrderedEvent,
    effect: OrderedEvent
  ): Promise<{ cause: string; effect: string } | undefined> {
    if (!isTemporalInversion(cause.timestamp, effect.timestamp)) return undefined;
    const calendar = await this.calendarOf?.();
    return {
      cause: namedMoment(cause.timestamp, calendar, cause.metadata),
      effect: namedMoment(effect.timestamp, calendar, effect.metadata),
    };
  }

  /** What a refusal names a stored event by: its description, and its metadata (the precision of its date). */
  private async storedNaming(id: string): Promise<Pick<OrderedEvent, 'description' | 'metadata'>> {
    const read = (description: unknown, metadata: unknown): Pick<OrderedEvent, 'description' | 'metadata'> => {
      let known: unknown = metadata;
      try {
        if (typeof metadata === 'string') known = JSON.parse(metadata);
      } catch {
        known = undefined;
      }
      return {
        ...(typeof description === 'string' && description !== '' ? { description } : {}),
        ...(known && typeof known === 'object' ? { metadata: known as Record<string, unknown> } : {}),
      };
    };
    if (this.isLocalExecution()) {
      const properties = (await this.getLocalGraphStore().getNode(id))?.properties;
      return read(properties?.description, properties?.metadata);
    }
    const session = getDatabaseManager().getNeo4jSession();
    const parameters: Record<string, unknown> = { id };
    try {
      const { records } = await session.run(
        `
          MATCH (e:Event {id: $id${graphPatternProperty(parameters, this.cloudGraphId())}})
          RETURN e.description AS description, e.metadata AS metadata
        `,
        parameters
      );
      return records[0] ? read(records[0].get('description'), records[0].get('metadata')) : {};
    } catch (error) {
      // The refusal stands without the description.
      rethrowCancellation(error);
      return {};
    } finally {
      await session.close();
    }
  }

  /**
   * Calculate the strength of a path based on relationship weights
   * Uses geometric mean to prevent single weak links from dominating
   */
  private calculatePathStrength(weights: number[]): number {
    if (weights.length === 0) {
      return 0;
    }

    // Use geometric mean for path strength calculation
    // This ensures that weak links significantly reduce overall strength
    const product = weights.reduce((acc, weight) => acc * weight, 1);
    return Math.pow(product, 1 / weights.length);
  }

  /**
   * Stores the causal relationship in the database (supports local and cloud modes)
   */
  /**
   * Write a link that already exists in the graph's version tree back into the
   * live store, keeping its id.
   *
   * Used when the live store is rebuilt from a version head (a new branch, a
   * rollback, a merge, an import). It skips the checks `createCausalLink`
   * applies -- the link was accepted when it was first made, and a tree that
   * came in through the importer is reported by the validator, not refused
   * here -- but the two events must exist in this graph.
   */
  async restoreCausalLink(relationship: StoredCausalRelationship): Promise<StoredCausalRelationship> {
    const stored = await this.storeCausalRelationship(
      relationship.cause_event_id,
      relationship.effect_event_id,
      {
        relationship_type: relationship.relationship_type,
        weight: relationship.weight,
        confidence: relationship.confidence,
        evidence: relationship.evidence,
      },
      relationship.id
    );
    await this.cacheInvalidationService.invalidateCausalCache();
    return stored;
  }

  private async storeCausalRelationship(
    causeId: string,
    effectId: string,
    relationship: CausalRelationship,
    /** Keep this id (a restore); a new link gets a generated one. */
    id?: string
  ): Promise<StoredCausalRelationship> {
    const config = loadConfig();

    if (config.localExecution.enabled) {
      // Local mode: use LocalGraphStore
      const graphStore = this.getLocalGraphStore();

      // Verify both events exist
      const causeNode = await graphStore.getNode(causeId);
      const effectNode = await graphStore.getNode(effectId);

      if (!causeNode || !effectNode) {
        throw new DatabaseError(
          'Failed to create causal relationship - one or both events may not exist',
          'createCausalRelationship'
        );
      }

      // Create the relationship
      const result = await graphStore.createRelationship(
        causeId,
        effectId,
        'CAUSES',
        {
          weight: relationship.weight,
          evidence: relationship.evidence,
          confidence: relationship.confidence,
          relationship_type: relationship.relationship_type,
          created_at: new Date().toISOString(),
        },
        id
      );

      if (!result) {
        throw new DatabaseError(
          'Failed to create causal relationship - nodes may not exist in local store',
          'createCausalRelationship'
        );
      }

      return {
        id: result.id,
        cause_event_id: causeId,
        effect_event_id: effectId,
        weight: relationship.weight,
        evidence: relationship.evidence,
        confidence: relationship.confidence,
        relationship_type: relationship.relationship_type,
      };
    } else {
      // Cloud mode: use Neo4j
      const session = getDatabaseManager().getNeo4jSession();
      const graphId = this.cloudGraphId();
      const linkId = id ?? `link_${randomUUID()}`;
      const parameters: Record<string, unknown> = {
        causeId,
        effectId,
        linkId,
        weight: relationship.weight,
        evidence: relationship.evidence,
        confidence: relationship.confidence,
        relationshipType: relationship.relationship_type,
      };
      const conditions: string[] = ['cause.id = $causeId', 'effect.id = $effectId'];
      // Both endpoints must already belong to this graph: a link from one
      // graph's event to another graph's event would be invisible to both and
      // is a write across the boundary.
      addGraphCondition(conditions, 'cause', graphId, parameters);
      addGraphCondition(conditions, 'effect', graphId, parameters);
      // The edge carries the graph too, which is what the cycle and chain
      // queries filter on.
      const graphEntry = graphPropertyEntry(parameters, graphId);

      try {
        const query = `
          MATCH (cause:Event)
          MATCH (effect:Event)
          ${whereClause(conditions)}
          // Keyed on the link's id (and graph): a create the driver retries
          // after a lost commit acknowledgement finds the link it already
          // made instead of making a second. Two links between the same events
          // have different ids, so they stay two.
          MERGE (cause)-[r:CAUSES {
            id: $linkId${graphEntry}
          }]->(effect)
          ON CREATE SET
            r.weight = $weight,
            r.evidence = $evidence,
            r.confidence = $confidence,
            r.relationship_type = $relationshipType,
            r.created_at = datetime()
          RETURN r
        `;

        const result = await session.run(query, parameters);

        if (result.records.length === 0) {
          throw new DatabaseError(
            'Failed to create causal relationship - one or both events may not exist',
            'createCausalRelationship'
          );
        }

        return {
          id: linkId,
          cause_event_id: causeId,
          effect_event_id: effectId,
          weight: relationship.weight,
          evidence: relationship.evidence,
          confidence: relationship.confidence,
          relationship_type: relationship.relationship_type,
        };
      } catch (error) {
        rethrowCancellation(error);
        if (error instanceof DatabaseError) {
          throw error;
        }
        throw new DatabaseError(
          'Failed to store causal relationship in database',
          'createCausalRelationship',
          error as Error
        );
      } finally {
        await session.close();
      }
    }
  }
}
