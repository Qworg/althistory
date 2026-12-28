import * as fs from 'fs';
import * as path from 'path';
import { storedCalendarSet } from '@althistory/calendar';
import type { VersionRef } from '@/models/Graph';
import type { StoredCausalRelationship } from './services/CausalService';
import { liveDiffersFromHead } from './services/GraphWriteVersioningService';
import { GraphRepairFailedError } from './utils/errors';
import { DatabaseManager, LocalDatabaseManager } from '@/utils/database';
import { LocalGraphStore } from '@/utils/LocalGraphStore';
import { GraphContextStore, GRAPHS_LIVE_DIRECTORY } from '@/utils/GraphContextStore';
import { adoptLegacyGraphStore } from '@/utils/legacyGraphAdoption';
import {
  TemporalService,
  CausalService,
  InferenceService,
  SimulationService,
  GraphCopyService,
  ValidationService,
  CacheInvalidationService,
  DatabaseOptimizationService,
  GraphService,
  ExportService,
  JobService,
  AuthService,
  RateLimitService,
  GraphWriteVersioningService,
} from '@/services';
import {
  EventRepository,
  ArcRepository,
  GraphRepository,
  VersionRepository,
  allowVersionWrites,
  refuseVersionWrites,
  clearVersionWriteRefusals,
  JobRepository,
  ApiKeyRepository,
} from '@/repositories';
import { AppConfig } from '@/utils/config';
import { graphWriteWaits } from '@/utils/graphWriteLock';
import { liveCountsOf, LiveStoreSyncService } from '@/services/LiveStoreSyncService';
import { type LiveCounts, LiveStoreCheck, type LiveStoreStatus } from '@/services/liveStoreCheck';
import { ChangeFeedService, replacedSummary } from '@/services/ChangeFeedService';
import { FeedbackService } from '@/services/feedback/FeedbackService';
import { SuggestionFeedbackRepository } from '@/repositories/SuggestionFeedbackRepository';
import { GenerationJobService } from '@/services/GenerationJobService';
import { recoverInterruptedCopies, resumeCopies, stopCopies } from '@/services/graphCopyJobs';
import { recoverInterruptedImports } from '@/services/importRecovery';
import {
  acquireRepairLock,
  removeBackupsOf,
  repairLiveStores,
  type LiveOnlyPlan,
  type LiveStoreRepairResult,
} from '@/services/liveStoreRepair';
import { FileLiveRebuildMarkers } from '@/services/liveRebuildMarkers';
import { GRAPH_SCOPED_LABELS } from '@/repositories/graphScope';

/** Nodes deleted per transaction when a graph's cloud live data is cleared. */
const LIVE_CLEAR_BATCH_SIZE = 1000;

/** The Cypher that deletes one label of a graph's cloud live data (`$graphId`); see `clearLiveStore`. */
export function liveClearQuery(label: (typeof GRAPH_SCOPED_LABELS)[number]): string {
  return `MATCH (n:${label}) WHERE n.graphId = $graphId AND n.id IS NOT NULL
           CALL { WITH n DETACH DELETE n } IN TRANSACTIONS OF ${LIVE_CLEAR_BATCH_SIZE} ROWS`;
}

/**
 * Repositories and services bound to exactly one graph.
 *
 * Returned by {@link Container.graphScopedRepositories}. The scope is carried
 * differently in the two modes: in local mode the graph is the live store, which
 * these objects capture at construction, and in cloud mode it is the graph id,
 * which every query they issue filters on. Either way there is no unscoped read
 * reachable through them. The two services are bound to the same graph as the
 * repositories, so `causalService` and `temporalService` read this graph's data,
 * not the process-wide legacy store the container-level getters resolve.
 */
export interface GraphScopedRepositories {
  eventRepository: EventRepository;
  arcRepository: ArcRepository;
  causalService: CausalService;
  temporalService: TemporalService;
}

/**
 * Upper bound on the container's per-graph repository cache. The stores
 * themselves are bounded (and evicted) by `GraphContextStore`; this cap only
 * keeps the thin repository wrappers from accumulating for graphs that are no
 * longer requested.
 */
const GRAPH_SCOPED_REPOSITORY_CACHE_LIMIT = 32;

/**
 * One cached repository wrapper together with the lease that keeps its store
 * safe.
 *
 * The store itself is in-memory: repositories write to it and never call
 * `save()`, so the only thing standing between a write and an eviction that
 * flushes and shuts the instance down is this lease. It is held for as long as
 * the wrapper is cached — the window in which the container can still hand these
 * repositories to a caller — and released (which flushes the store) when the
 * wrapper is dropped.
 */
interface GraphScopedRepositoryEntry {
  store?: LocalGraphStore;
  repositories: GraphScopedRepositories;
  release: () => Promise<void>;
}

/**
 * Service container interface for dependency injection
 */
export interface ServiceContainer {
  // Core services
  temporalService: TemporalService;
  causalService: CausalService;
  inferenceService: InferenceService;
  simulationService: SimulationService;
  graphCopyService: GraphCopyService;
  validationService: ValidationService;
  cacheInvalidationService: CacheInvalidationService;
  databaseOptimizationService: DatabaseOptimizationService;

  // Phase 1 I/O services
  graphService: GraphService;
  exportService: ExportService;
  jobService: JobService;
  graphWriteVersioningService: GraphWriteVersioningService;
  liveStoreSyncService: LiveStoreSyncService;
  /** The live change feed: every committed change to a graph is announced on it. */
  changeFeedService: ChangeFeedService;
  /** Generation jobs: `generate timeline`, `branch` and `expand`, run by the app. */
  generationJobService: GenerationJobService;

  // Repositories
  eventRepository: EventRepository;
  arcRepository: ArcRepository;

  // Graph-scoped repositories and the live-store registry they draw from
  graphContextStore: GraphContextStore;
  graphScopedRepositories(graphId: string): Promise<GraphScopedRepositories>;
  /** The same, refusing (`NotFoundError`) a graph that does not exist or was deleted. */
  existingGraphRepositories(graphId: string): Promise<GraphScopedRepositories>;

  // Phase 1 I/O repositories
  graphRepository: GraphRepository;
  versionRepository: VersionRepository;
  jobRepository: JobRepository;
  suggestionFeedbackRepository: SuggestionFeedbackRepository;

  // Phase 3: Authentication & Batch API
  authService: AuthService;
  rateLimitService: RateLimitService;
  apiKeyRepository: ApiKeyRepository;

  // Infrastructure
  databaseManager: DatabaseManager | LocalDatabaseManager;
  config: AppConfig;
}

/**
 * Dependency injection container
 */
/** A copy of the object without its unset fields, so unset options keep a service's defaults. */
function definedOnly<T extends object>(value: T | undefined): Partial<T> {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([, entry]) => entry !== undefined)) as Partial<T>;
}

export class Container implements ServiceContainer {
  private _temporalService?: TemporalService;
  private _causalService?: CausalService;
  private _inferenceService?: InferenceService;
  private _simulationService?: SimulationService;
  private _graphCopyService?: GraphCopyService;
  private _validationService?: ValidationService;
  private _cacheInvalidationService?: CacheInvalidationService;
  private _databaseOptimizationService?: DatabaseOptimizationService;
  private _eventRepository?: EventRepository;
  private _arcRepository?: ArcRepository;
  private _graphContextStore?: GraphContextStore;
  private readonly _graphScopedRepositories = new Map<string, GraphScopedRepositoryEntry>();

  // Phase 1 I/O services
  private _graphService?: GraphService;
  private _exportService?: ExportService;
  private _jobService?: JobService;
  private _graphWriteVersioningService?: GraphWriteVersioningService;
  private _liveStoreSyncService?: LiveStoreSyncService;
  /** Cloud mode, once the server has started the check (`startLiveStoreCheck`). */
  private liveStoreCheck?: LiveStoreCheck;
  private _changeFeedService?: ChangeFeedService;
  private _feedbackService?: FeedbackService;
  private _generationJobService?: GenerationJobService;

  // Phase 1 I/O repositories
  private _graphRepository?: GraphRepository;
  private _versionRepository?: VersionRepository;
  private _jobRepository?: JobRepository;
  private _suggestionFeedbackRepository?: SuggestionFeedbackRepository;

  // Phase 3: Authentication & Batch API
  private _authService?: AuthService;
  private _rateLimitService?: RateLimitService;
  private _apiKeyRepository?: ApiKeyRepository;

  constructor(
    public readonly databaseManager: DatabaseManager | LocalDatabaseManager,
    public readonly config: AppConfig
  ) {}

  /**
   * Get temporal service instance (singleton)
   */
  get temporalService(): TemporalService {
    if (!this._temporalService) {
      // TemporalService takes repositories, not a database manager: wiring the
      // manager in here made the service hold a DatabaseManager as if it were an
      // EventRepository. See the report: this is a behaviour fix, not a no-op.
      this._temporalService = new TemporalService(this.eventRepository, this.arcRepository);
    }
    return this._temporalService;
  }

  /**
   * Get causal service instance (singleton)
   */
  get causalService(): CausalService {
    if (!this._causalService) {
      this._causalService = new CausalService();
    }
    return this._causalService;
  }

  /**
   * Get inference service instance (singleton)
   */
  get inferenceService(): InferenceService {
    if (!this._inferenceService) {
      this._inferenceService = new InferenceService();
    }
    return this._inferenceService;
  }

  /**
   * Get simulation service instance (singleton).
   *
   * The engine holds no storage of its own: it reads and writes through
   * `graphScopedRepositories`, so a simulation run can never touch a graph the
   * caller did not name.
   */
  get simulationService(): SimulationService {
    if (!this._simulationService) {
      this._simulationService = new SimulationService({
        inferenceService: this.inferenceService,
        validationService: this.validationService,
        graphScopedRepositories: (graphId: string) => this.graphScopedRepositories(graphId),
        requireGraph: (graphId: string) => this.graphService.requireGraph(graphId),
        // Versions each milestone and announces it on the live feed.
        recorder: this.graphWriteVersioningService,
        // A hop of months or years is stepped in the graph's own calendar.
        graphCalendar: async (graphId: string) =>
          storedCalendarSet((await this.graphRepository.findById(graphId))?.calendar),
      });
    }
    return this._simulationService;
  }

  /**
   * Get graph copy service instance (singleton)
   */
  get graphCopyService(): GraphCopyService {
    if (!this._graphCopyService) {
      // Each copy opens, and closes, its own session: one held for the life
      // of the process is lost the first time a request using it is cancelled.
      // In local mode each graph has its own store, which the global session
      // does not read: a partial copy selects from the source's own.
      this._graphCopyService = new GraphCopyService(
        undefined,
        this.databaseManager instanceof LocalDatabaseManager
          ? { liveRepositories: (graphId) => this.graphScopedRepositories(graphId) }
          : {}
      );
    }
    return this._graphCopyService;
  }

  /**
   * Get validation service instance (singleton)
   */
  get validationService(): ValidationService {
    if (!this._validationService) {
      this._validationService = new ValidationService();
    }
    return this._validationService;
  }

  /**
   * Get cache invalidation service instance (singleton)
   */
  get cacheInvalidationService(): CacheInvalidationService {
    if (!this._cacheInvalidationService) {
      this._cacheInvalidationService = new CacheInvalidationService();
    }
    return this._cacheInvalidationService;
  }

  /**
   * Get database optimization service instance (singleton)
   */
  get databaseOptimizationService(): DatabaseOptimizationService {
    if (!this._databaseOptimizationService) {
      this._databaseOptimizationService = new DatabaseOptimizationService();
    }
    return this._databaseOptimizationService;
  }

  /**
   * Get event repository instance (singleton)
   */
  get eventRepository(): EventRepository {
    if (!this._eventRepository) {
      this._eventRepository = new EventRepository(
        this.databaseManager,
        this.validationService,
        this.cacheInvalidationService
      );
    }
    return this._eventRepository;
  }

  /**
   * Get arc repository instance (singleton)
   */
  get arcRepository(): ArcRepository {
    if (!this._arcRepository) {
      // ArcRepository ignores everything but the database manager, so it is not
      // given `this.temporalService`: temporalService needs arcRepository, and
      // that back-reference recursed during construction.
      this._arcRepository = new ArcRepository(
        this.databaseManager,
        this.validationService,
        undefined,
        this.cacheInvalidationService
      );
    }
    return this._arcRepository;
  }

  /**
   * Get the per-graph live-store registry (singleton).
   *
   * Owns one `LocalGraphStore` per graph under
   * `<dataDirectory>/graphs-live/<graphId>.json`; the store's lifecycle (lazy
   * load, LRU cache, shutdown) lives there, not in this container.
   */
  get graphContextStore(): GraphContextStore {
    if (!this._graphContextStore) {
      this._graphContextStore = new GraphContextStore({
        dataDirectory: path.join(this.config.localExecution.dataDirectory, GRAPHS_LIVE_DIRECTORY),
      });
    }
    return this._graphContextStore;
  }

  /**
   * The repositories of a graph that exists, for a caller that takes a graph's
   * id from a person or a program and does not go through `graphContext`.
   */
  async existingGraphRepositories(graphId: string): Promise<GraphScopedRepositories> {
    await this.graphService.requireGraph(graphId);
    return this.graphScopedRepositories(graphId);
  }

  /**
   * Get repositories bound to one graph.
   *
   * Cloud mode has one database for every graph, so the graph is carried on the
   * rows and named on every query: the repositories and the causal service are
   * constructed with the graph id and filter by it (see
   * `@/repositories/graphScope`). Local mode needs none of that -- the graph is
   * the store -- so the local branch below passes no graph id and its queries
   * are unchanged.
   *
   * The store is resolved through `GraphContextStore` (which caches and bounds
   * the stores themselves) and wrapped in a dedicated `LocalDatabaseManager`, so
   * every query the returned repositories issue is scoped to that graph's file.
   * Wrappers are cached per store identity: when `GraphContextStore` evicts and
   * later reloads a graph, the store instance changes, so the stale wrapper is
   * replaced rather than left pointing at a shut-down store.
   *
   * The cached store is held under a `GraphContextStore` LEASE, not a borrowed
   * reference. Every write saves the store itself (#56), but without the lease
   * a sibling eviction could shut the store down and a later request load a
   * second instance of the same graph while a cached wrapper (and any caller it
   * was handed to) still wrote to the first; the lease keeps the entry resident
   * for exactly the window in which this cache can hand the repositories out
   * again.
   */
  async graphScopedRepositories(graphId: string): Promise<GraphScopedRepositories> {
    if (!(this.databaseManager instanceof LocalDatabaseManager)) {
      const cached = this._graphScopedRepositories.get(graphId);
      if (cached) {
        return cached.repositories;
      }
      const eventRepository = new EventRepository(
        this.databaseManager,
        this.validationService,
        this.cacheInvalidationService,
        { graphId }
      );
      const arcRepository = new ArcRepository(
        this.databaseManager,
        this.validationService,
        undefined,
        this.cacheInvalidationService,
        { graphId, calendarOf: () => this.graphWriteVersioningService.calendarOf(graphId) }
      );
      const repositories: GraphScopedRepositories = {
        eventRepository,
        arcRepository,
        causalService: new CausalService({
          graphId,
          calendarOf: () => this.graphWriteVersioningService.calendarOf(graphId),
        }),
        temporalService: new TemporalService(eventRepository, arcRepository, { graphId }),
      };
      this._graphScopedRepositories.set(graphId, {
        repositories,
        release: async () => {},
      });
      return repositories;
    }

    const leased = await this.graphContextStore.lease(graphId);

    const cached = this._graphScopedRepositories.get(graphId);
    if (cached && cached.store === leased.store) {
      // This wrapper already holds a lease on the same store, so the one just
      // taken is redundant; drop it rather than letting the counters drift.
      await leased.release();
      return cached.repositories;
    }
    if (cached) {
      // The store identity changed (it was evicted and reloaded from disk), so
      // the cached wrapper points at a shut-down instance: flush and release it
      // before replacing it.
      this._graphScopedRepositories.delete(graphId);
      await cached.release();
    }

    const store = leased.store;
    const databaseManager = new LocalDatabaseManager(store);
    const eventRepository = new EventRepository(databaseManager, this.validationService, this.cacheInvalidationService);
    const arcRepository = new ArcRepository(
      databaseManager,
      this.validationService,
      undefined,
      this.cacheInvalidationService,
      { calendarOf: () => this.graphWriteVersioningService.calendarOf(graphId) }
    );
    const repositories: GraphScopedRepositories = {
      eventRepository,
      arcRepository,
      // Bound to this graph's store, so causal reads, writes and caches stay
      // inside the request's graph instead of the process-wide singleton.
      causalService: new CausalService({
        graphStore: store,
        graphId,
        calendarOf: () => this.graphWriteVersioningService.calendarOf(graphId),
      }),
      // Constructed from the scoped repositories, so temporal queries (e.g.
      // findEventsInRange) read this graph rather than the global store.
      temporalService: new TemporalService(eventRepository, arcRepository, { graphId }),
    };

    this._graphScopedRepositories.set(graphId, {
      store,
      repositories,
      release: leased.release,
    });
    await this.evictGraphScopedRepositoriesOverflow();
    return repositories;
  }

  /**
   * Drop oldest repository wrappers once the per-graph cache is over its bound,
   * releasing each one's store lease.
   *
   * A released store is either flushed by the eviction it triggers or stays
   * resident; either way its pending writes are persisted rather than dropped
   * with the wrapper.
   */
  private async evictGraphScopedRepositoriesOverflow(): Promise<void> {
    while (this._graphScopedRepositories.size > GRAPH_SCOPED_REPOSITORY_CACHE_LIMIT) {
      const oldest = this._graphScopedRepositories.keys().next().value;
      if (oldest === undefined) {
        return;
      }
      const entry = this._graphScopedRepositories.get(oldest);
      this._graphScopedRepositories.delete(oldest);
      if (entry) {
        await entry.release();
      }
    }
  }

  // Phase 1 I/O Repositories

  /**
   * Get version repository instance (singleton)
   */
  get versionRepository(): VersionRepository {
    if (!this._versionRepository) {
      this._versionRepository = new VersionRepository({
        dataDir: this.config.localExecution.dataDirectory,
      });
    }
    return this._versionRepository;
  }

  /**
   * Get graph repository instance (singleton)
   */
  get graphRepository(): GraphRepository {
    if (!this._graphRepository) {
      this._graphRepository = new GraphRepository({
        dataDir: this.config.localExecution.dataDirectory,
      });
    }
    return this._graphRepository;
  }

  /**
   * Get job repository instance (singleton)
   */
  get jobRepository(): JobRepository {
    if (!this._jobRepository) {
      this._jobRepository = new JobRepository({
        dataDir: this.config.localExecution.dataDirectory,
      });
    }
    return this._jobRepository;
  }

  // Phase 1 I/O Services

  /**
   * Get graph service instance (singleton)
   */
  /**
   * The live change feed (singleton): the one bus every committed change is
   * announced on, and the WebSocket handler's source of change messages.
   */
  get changeFeedService(): ChangeFeedService {
    if (!this._changeFeedService) {
      this._changeFeedService = new ChangeFeedService();
    }
    return this._changeFeedService;
  }

  /**
   * In-app feedback (singleton): files the app's reports as GitHub issues when
   * FEEDBACK_GITHUB_TOKEN and FEEDBACK_GITHUB_REPO are set (issue #49). One
   * instance, so its rate limits hold across requests.
   */
  get feedbackService(): FeedbackService {
    if (!this._feedbackService) {
      this._feedbackService = new FeedbackService();
      if (this._feedbackService.config.problem) {
        console.warn(`[feedback] ${this._feedbackService.config.problem}`);
      }
    }
    return this._feedbackService;
  }

  /**
   * Generation jobs (singleton): the app runs `generate timeline`, `branch` and
   * `expand` itself, as cancellable jobs, so it stays the one writer.
   */
  get generationJobService(): GenerationJobService {
    if (!this._generationJobService) {
      this._generationJobService = new GenerationJobService({
        container: () => this,
        changeFeed: this.changeFeedService,
        limits: definedOnly(this.config.generation),
      });
    }
    return this._generationJobService;
  }

  /**
   * Rebuilds a graph's live store from its version head after an operation
   * that wrote only the version tree (singleton).
   */
  get liveStoreSyncService(): LiveStoreSyncService {
    if (!this._liveStoreSyncService) {
      this._liveStoreSyncService = new LiveStoreSyncService({
        checkout: (graphId, options) =>
          this.graphRepository.checkout(
            graphId,
            undefined,
            options?.unreadable ? { unreadable: options.unreadable } : {}
          ),
        scopedRepositories: (graphId) => this.graphScopedRepositories(graphId),
        clearLiveStore: (graphId) => this.clearLiveStore(graphId),
        // The rebuilt store records the version it holds, so a restart can
        // tell a store that fell behind its head (#56). Local mode only.
        headVersion: async (graphId) => (await this.graphRepository.getLatestVersion(graphId))?.version ?? null,
        markSynced: async (graphId, version) => {
          if (!(this.databaseManager instanceof LocalDatabaseManager)) return;
          await this.graphContextStore.withStore(graphId, (store) => store.setSyncedVersion(version));
        },
        invalidateCaches: async () => {
          await this.cacheInvalidationService.invalidateCausalCache();
          await this.cacheInvalidationService.invalidateTemporalCache();
        },
        // Cloud mode: a rebuild cut short is recorded and finished at the next
        // start (#87). Local mode's startup repair already does that.
        ...(this.databaseManager instanceof LocalDatabaseManager
          ? {}
          : {
              markers: new FileLiveRebuildMarkers(path.join(this.config.localExecution.dataDirectory, 'live-rebuilds')),
              graphExists: async (graphId: string) => (await this.graphRepository.findById(graphId)) !== null,
            }),
        // The live store holds the new head: tell whoever is watching the graph.
        onReplaced: (graphId, result, reason) => {
          this.liveStoreCheck?.settled(graphId);
          this.changeFeedService.publish(graphId, {
            kind: 'replaced',
            reason,
            summary:
              replacedSummary(reason) +
              (result.skipped.length > 0
                ? ` (${result.skipped.length} ${result.skipped.length === 1 ? 'entity' : 'entities'} could not be restored)`
                : ''),
            counts: { events: result.events, arcs: result.arcs, relationships: result.relationships },
            ...(result.skipped.length > 0 ? { skipped: result.skipped.length } : {}),
            ...(result.warnings && result.warnings.length > 0 ? { warnings: result.warnings.length } : {}),
          });
        },
      });
    }
    return this._liveStoreSyncService;
  }

  /** Remove every live entity of one graph, and nothing of any other graph. */
  async clearLiveStore(graphId: string): Promise<void> {
    if (this.databaseManager instanceof LocalDatabaseManager) {
      // Local mode: the graph is the store.
      const leased = await this.graphContextStore.lease(graphId);
      try {
        await leased.store.clear();
      } finally {
        await leased.release();
      }
      return;
    }
    // Cloud mode: one database, with the graph stamped on every row. Every
    // label a graph copy writes (the same list), one at a time, and in batches
    // of their own transactions, so a graph of any size stays inside Neo4j's
    // transaction memory (#87). `n.id IS NOT NULL` is what lets the match seek
    // the label's `(graphId, id)` index -- the Event and Arc uniqueness
    // constraints, InferredPressure's own index: with the graph alone, no
    // index applies and Neo4j scans every node of the label in the database
    // (the cloud suite checks the plan). Every entity has an id. A batch that
    // fails leaves the rest for the rebuild's next attempt, which its marker
    // guarantees.
    const session = this.databaseManager.getNeo4jSession();
    try {
      for (const label of GRAPH_SCOPED_LABELS) {
        await session.run(liveClearQuery(label), { graphId });
      }
    } finally {
      await session.close();
    }
  }

  /**
   * How many events, arcs and links Neo4j holds, of each graph or of one
   * (cloud mode). Neo4j itself ends a query that runs past `timeoutMs`.
   */
  private async neo4jCounts(timeoutMs: number, graphId?: string): Promise<Map<string, LiveCounts>> {
    const counts = new Map<string, LiveCounts>();
    const session = (this.databaseManager as DatabaseManager).getReadOnlySession();
    const scope = graphId === undefined ? '' : ' {graphId: $graphId}';
    const until = Date.now() + timeoutMs;
    try {
      for (const [kind, pattern] of [
        ['events', `(x:Event${scope})`],
        ['arcs', `(x:Arc${scope})`],
        ['relationships', `(:Event)-[x:CAUSES${scope}]->(:Event)`],
      ] as const) {
        const left = until - Date.now();
        if (left <= 0) throw new Error('The count of Neo4j ran past its time');
        const { records } = await session.run(
          `MATCH ${pattern} WHERE x.graphId IS NOT NULL RETURN x.graphId AS graphId, count(x) AS total`,
          graphId === undefined ? {} : { graphId },
          { timeout: Math.max(1, Math.floor(left)) }
        );
        for (const record of records) {
          const id = String(record.get('graphId'));
          const known = counts.get(id) ?? { events: 0, arcs: 0, relationships: 0 };
          counts.set(id, { ...known, [kind]: Number(record.get('total')) });
        }
      }
    } finally {
      await session.close();
    }
    return counts;
  }

  /**
   * Cloud mode, once the server is ready: look, beside it, for graphs whose
   * versions and Neo4j are of different days (`liveStoreCheck.ts`). The result
   * is for a test; nothing waits for it.
   */
  startLiveStoreCheck(limits?: ConstructorParameters<typeof LiveStoreCheck>[0]['limits']): Promise<unknown> {
    if (this.databaseManager instanceof LocalDatabaseManager) return Promise.resolve();
    this.liveStoreCheck?.stop();
    this.liveStoreCheck = new LiveStoreCheck({
      graphs: async () =>
        (
          await this.graphRepository.findAll({
            limit: Number.MAX_SAFE_INTEGER,
            includeDeleted: true,
          })
        ).graphs.map(({ id, metadata, status }) => ({
          id,
          counts: { events: metadata.eventCount, arcs: metadata.arcCount, relationships: metadata.relationshipCount },
          deleted: status === 'deleted',
        })),
      standing: (graphId) => this.graphRepository.standingOf(graphId),
      liveCounts: (timeoutMs, graphId) => this.neo4jCounts(timeoutMs, graphId),
      headVersion: async (graphId) => {
        const latest = await this.graphRepository.getLatestVersion(graphId);
        return latest && { version: latest.version, timestamp: latest.timestamp };
      },
      headCounts: async (graphId) =>
        liveCountsOf(graphId, await this.graphRepository.checkout(graphId, undefined, { unreadable: [] })),
      isWriting: graphWriteWaits,
      limits,
    });
    return this.liveStoreCheck.run();
  }

  /** Remove the live data of a graph that is going for good, in local mode with the file that held it. */
  async removeLiveStore(graphId: string): Promise<void> {
    await this.clearLiveStore(graphId);
    if (!(this.databaseManager instanceof LocalDatabaseManager)) return;
    const cached = this._graphScopedRepositories.get(graphId);
    this._graphScopedRepositories.delete(graphId);
    await cached?.release();
    await this.graphContextStore.remove(graphId);
  }

  /**
   * Remove all that is kept of a graph outside its version store, for a graph
   * that is going for good: its live data, the backups and the copies a repair
   * set aside, the exports made from it, and the record of a rebuild under way.
   */
  private async removeGraphData(graphId: string): Promise<void> {
    const steps = [
      () => this.removeLiveStore(graphId),
      () => this.liveStoreSyncService.forget(graphId),
      () => removeBackupsOf(graphId, this.backupDirectory),
      () => this.jobService.removeExportsOf(graphId),
    ];
    const failures: unknown[] = [];
    for (const step of steps) await step().catch((error: unknown) => void failures.push(error));
    if (failures.length > 0) throw failures[0];
  }

  private get backupDirectory(): string {
    return path.join(this.config.localExecution.dataDirectory, 'backups');
  }

  get graphService(): GraphService {
    if (!this._graphService) {
      this._graphService = new GraphService({
        dataDir: this.config.localExecution.dataDirectory,
        // Branch, rollback and merge write only the version tree; bring the
        // graph's live store up to the new head so the UI shows it.
        onHeadReplaced: async (graphId, reason, control) => {
          await this.liveStoreSyncService.materialize(graphId, reason, control);
        },
        onVersionOnly: (graphId, version) => this.noteLiveStoreHolds(graphId, version),
        // A graph made, renamed, given a calendar or deleted is announced to
        // whoever is watching the graph list.
        onGraphChanged: (graphId, change) => {
          this.changeFeedService.publish(graphId, change);
          if (change.operation === 'delete') {
            this.changeFeedService.forget(graphId);
            this.liveStoreCheck?.settled(graphId);
          }
        },
        beforeRestore: (graphId) => this.repairDeletedGraph(graphId),
        removeGraphData: (graphId) => this.removeGraphData(graphId),
        // A merge never commits a graph whose own export would not import.
        exportProblems: (graph, data, everyFault) => this.exportService.problemsOf(graph, data, everyFault),
      });
    }
    return this._graphService;
  }

  /**
   * Get the live-store-to-version-store bridge (singleton).
   *
   * Entity writes (event/arc/causal) go through this so the active graph's
   * version history and ExportService see UI-created data, not just imports.
   */
  get graphWriteVersioningService(): GraphWriteVersioningService {
    if (!this._graphWriteVersioningService) {
      this._graphWriteVersioningService = new GraphWriteVersioningService({
        graphRepository: this.graphRepository,
        changeFeed: this.changeFeedService,
        onCommitted: (graphId, version) => this.noteLiveStoreHolds(graphId, version),
      });
    }
    return this._graphWriteVersioningService;
  }

  /**
   * The live store holds the write each version records: it now holds that
   * version too, if it held the one before (#56). Recorded now (without a
   * second save of the whole store), so a restart finds it current and does
   * not rebuild it. Local mode only.
   */
  private async noteLiveStoreHolds(graphId: string, version: VersionRef): Promise<void> {
    if (!(this.databaseManager instanceof LocalDatabaseManager)) return;
    await this.graphContextStore.withStore(graphId, (store) =>
      store.recordCommitted(version.parentVersion, version.version)
    );
  }

  /**
   * Get export service instance (singleton)
   */
  get exportService(): ExportService {
    if (!this._exportService) {
      this._exportService = new ExportService({
        dataDir: this.config.localExecution.dataDirectory,
        // Unset keeps the service's Req 5.4 default (10,000 entities).
        asyncExportThreshold: this.config.localExecution.exportAsyncEntityThreshold,
        // Unset keeps the 50 MB in-memory ceiling.
        maxInMemorySize: this.config.localExecution.exportMaxInMemoryBytes,
      });
    }
    return this._exportService;
  }

  /**
   * Get job service instance (singleton)
   */
  get jobService(): JobService {
    if (!this._jobService) {
      this._jobService = new JobService({
        dataDir: this.config.localExecution.dataDirectory,
        // The job path streams, so this only has to agree with the container's
        // export service; it keeps the two ceilings from diverging.
        maxInMemorySize: this.config.localExecution.exportMaxInMemoryBytes,
        // A job that embeds referenced entities has to re-check the requester's
        // access when it runs, long after the request. The auth service holds
        // the live key repository, so the key is resolved through it.
        resolveApiKey: (id) => this.authService.getApiKey(id),
      });
    }
    return this._jobService;
  }

  /**
   * What people said about the causal links the graph suggested: files under
   * the data directory, in every mode (singleton, read lazily per graph).
   */
  get suggestionFeedbackRepository(): SuggestionFeedbackRepository {
    if (!this._suggestionFeedbackRepository) {
      this._suggestionFeedbackRepository = new SuggestionFeedbackRepository({
        dataDir: this.config.localExecution.dataDirectory,
      });
    }
    return this._suggestionFeedbackRepository;
  }

  // Phase 3: Authentication & Batch API

  /**
   * Get API key repository instance (singleton)
   */
  get apiKeyRepository(): ApiKeyRepository {
    if (!this._apiKeyRepository) {
      this._apiKeyRepository = new ApiKeyRepository({
        dataDir: this.config.localExecution.dataDirectory,
      });
    }
    return this._apiKeyRepository;
  }

  /**
   * Get auth service instance (singleton)
   */
  get authService(): AuthService {
    if (!this._authService) {
      this._authService = new AuthService({
        dataDir: this.config.localExecution.dataDirectory,
      });
    }
    return this._authService;
  }

  /**
   * Get rate limit service instance (singleton)
   */
  get rateLimitService(): RateLimitService {
    if (!this._rateLimitService) {
      let redisClient: import('redis').RedisClientType | undefined;
      if (!(this.databaseManager instanceof LocalDatabaseManager)) {
        try {
          redisClient = (this.databaseManager as DatabaseManager).getRedisClient();
        } catch {
          // Redis client may not be initialized yet
        }
      }
      this._rateLimitService = new RateLimitService({
        dataDir: this.config.localExecution.dataDirectory,
        redisClient,
      });
    }
    return this._rateLimitService;
  }

  /**
   * Initialize all services and perform health checks
   */
  /**
   * In local mode the live stores are repaired under a lock on the data
   * directory (see `acquireRepairLock`). `whenRepairLocked`: what to do when
   * another process holds it -- `wait` for it (the app), or `fail` with
   * `RepairLockHeldError` (the CLI's direct engine, which then writes
   * nothing).
   */
  async initialize({
    whenRepairLocked = 'wait',
    createAdminKey = true,
  }: { whenRepairLocked?: 'wait' | 'fail'; createAdminKey?: boolean } = {}): Promise<void> {
    console.log('🔧 Initializing service container...');

    try {
      // Initialize database connections
      await this.databaseManager.initializeNeo4j();
      await this.databaseManager.initializeRedis();

      // Perform health check
      const health = await this.databaseManager.healthCheck();
      if (!health.neo4j || !health.redis) {
        throw new Error(`Database health check failed: Neo4j=${health.neo4j}, Redis=${health.redis}`);
      }

      // Initialize Phase 1 I/O services in every mode.
      //
      // GraphService, ExportService and JobService build their own
      // GraphRepository/VersionRepository/JobRepository from
      // `localExecution.dataDirectory`, and there is no Redis- or Neo4j-backed
      // implementation of them: graph metadata, jobs, versions and API keys are
      // files in cloud mode exactly as in local mode. In cloud mode the Neo4j
      // and Redis connections serve the *entities* (the graph-scoped
      // repositories above) and Redis holds the rate-limit snapshot.
      // Initialising these services in cloud mode is what makes the
      // graph/export/job routes work there instead of failing against an
      // uninitialised store (e.g. a missing jobs directory). Because that state
      // is per process, cloud mode is a single replica -- enforced by
      // `validateConfig`.
      await this.graphService.initialize();

      // Legacy live-store adoption is a local-execution migration of the
      // pre-multi-graph `graph.json`; it stays local-only.
      if (this.config.localExecution.enabled) {
        await this.adoptLegacyLiveStore();
      }

      await this.exportService.initialize();
      // Copies a stopped server left half made are removed first: the job
      // service's startup sweep would fail their jobs and leave the graphs (#47).
      await this.jobRepository.initialize();
      resumeCopies();
      // Only a server runs jobs, so only a server settles those a stopped one
      // left: a CLI command on the data directory of a running server would
      // otherwise fail its jobs and remove the graphs they are filling.
      const settlesJobs = whenRepairLocked === 'wait';
      let landedIn: string[] = [];
      if (settlesJobs) {
        // Imports first: a graph one was filling is hidden like a copy, and
        // the copy sweep removes what no job accounts for.
        const imports = await recoverInterruptedImports(this);
        landedIn = imports.landedIn;
        const removedCopies = await recoverInterruptedCopies(this);
        if (removedCopies > 0)
          console.warn(`Removed ${removedCopies} unfinished graph copies left by a previous process`);
      }
      // A live store a killed process left behind its version head is rebuilt
      // from the head before anything reads or writes it (#56). After the copy
      // sweep, so a copy it removed is not rebuilt; before the jobs start.
      if (this.config.localExecution.enabled) {
        const lock = await acquireRepairLock(this.config.localExecution.dataDirectory, {
          wait: whenRepairLocked === 'wait',
        });
        try {
          await this.repairLiveStores(() => lock.heartbeat());
        } finally {
          await lock.release();
        }
      } else {
        // Cloud mode: a crash between an import's version and the marker of
        // the rebuild that follows it is seen only here.
        for (const graphId of landedIn) {
          await this.liveStoreSyncService.materialize(graphId, 'import').catch((error: unknown) => {
            console.error(`Could not rebuild graph ${graphId} from the import a previous process saved:`, error);
          });
        }
      }
      if (settlesJobs) await this.repairMetadata();
      await this.jobService.initialize({ settleOthers: settlesJobs });
      // A graph a stopped process was removing for good: its folder is out of
      // the way already, and the rest of it goes now. After the job service has
      // read its jobs, before it takes one up.
      if (settlesJobs) await this.graphService.finishRemovals();
      this.jobService.start();

      // Initialize Phase 3: Authentication services (all modes)
      console.log('🔐 Initializing authentication services...');
      // (The CLI, working on the files itself, needs no key store.)
      if (createAdminKey) await this.authService.initialize();
      await this.rateLimitService.initialize();

      const mode = this.config.localExecution.enabled ? 'Local Mode' : 'Cloud Mode';
      // One statement, because there is one truth. `validateConfig` refuses to
      // start cloud mode without CLOUD_SINGLE_REPLICA_STATE, but that variable
      // is an assertion by the operator, not a detection: this line says what
      // the state actually is, not what the deployment was meant to be.
      if (this.config.localExecution.enabled) {
        console.log(`📦 Service container initialized (${mode}).`);
        console.log(
          `📁 Phase 1/3 I/O storage is file-backed JSON under ${this.config.localExecution.dataDirectory}: ` +
            'graph, export/job, version, API-key and rate-limit state.'
        );
      } else {
        console.log(`📦 Service container initialized (${mode}).`);
        console.log(
          '☁️  Entities are in Neo4j. Per process, not shared between replicas: ' +
            `graph metadata, export/job records, versions and API keys (files under ${this.config.localExecution.dataDirectory}) ` +
            'and the rate-limit counters (in memory, snapshotted to Redis every 30 s when they change). ' +
            'The deployment must be a single replica with a persistent volume; CLOUD_SINGLE_REPLICA_STATE asserts that, it does not verify it.'
        );
      }
    } catch (error) {
      console.error('❌ Failed to initialize service container:', error);
      throw error;
    }
  }

  /**
   * Adopt the historical single live-store file into the active graph, once.
   *
   * Runs after `graphService.initialize()` (and therefore after the graph
   * repository is initialised). It is deliberately limited to local mode:
   * although the per-graph live store is file-backed in both modes, adopting a
   * pre-multi-graph `graph.json` is a local-execution migration step, so cloud
   * deployments start from an empty graph index rather than silently importing
   * whatever file happens to sit in the data directory. See
   * `adoptLegacyGraphStore` for the guard and failure policy.
   */
  private async adoptLegacyLiveStore(): Promise<void> {
    const legacyFilePath = path.join(this.config.localExecution.dataDirectory, this.config.localExecution.graphFile);
    await adoptLegacyGraphStore({
      legacyFilePath,
      graphContextStore: this.graphContextStore,
      graphRepository: this.graphRepository,
    });
  }

  /** Bring the counts of each graph up to its head where a killed process left them behind it. */
  private async repairMetadata(): Promise<void> {
    const { graphs } = await this.graphRepository.findAll({ limit: Number.MAX_SAFE_INTEGER });
    for (const graph of graphs) {
      try {
        if (await this.graphRepository.repairMetadata(graph.id)) {
          console.warn(`Recounted graph ${graph.id}: its counts were behind its version head`);
        }
      } catch (error) {
        console.error(`Could not check the counts of graph ${graph.id}:`, error);
      }
    }
  }

  /**
   * What a start does for every other graph, for a deleted one about to be
   * restored: a start leaves deleted graphs alone, so one whose live store or
   * counts a stopped process left behind its head is still as it was then.
   */
  private async repairDeletedGraph(graphId: string): Promise<void> {
    if (this.config.localExecution.enabled) {
      // Its repair may have failed when the app started, before it was
      // deleted, and its writes been refused since: it is tried again.
      await this.graphContextStore.allowWrites(graphId);
      allowVersionWrites(this.config.localExecution.dataDirectory, graphId);
      const { failed } = await this.checkLiveStores([graphId]);
      if (failed.length > 0) {
        await this.refuseGraphWrites(graphId);
        throw new GraphRepairFailedError(
          graphId,
          `Graph '${graphId}' was not restored: its contents could not be checked against its newest version ` +
            '(the server log says why). It is still listed as deleted; fix the cause and restore it again.'
        );
      }
    }
    await this.graphRepository.repairMetadata(graphId);
  }

  /** Check the live store of each graph against its head, and rebuild those behind it (`@/services/liveStoreRepair`). */
  private checkLiveStores(graphIds: string[], heartbeat?: () => Promise<void>): Promise<LiveStoreRepairResult> {
    return repairLiveStores({
      graphIds: async () => graphIds,
      latestVersion: (graphId) => this.graphRepository.getLatestVersion(graphId),
      liveStoreFile: (graphId) => this.graphContextStore.getFilePath(graphId),
      backupDirectory: this.backupDirectory,
      planLiveOnly: (graphId) => this.planLiveOnly(graphId),
      materialize: (graphId) => this.liveStoreSyncService.materialize(graphId, 'sync'),
      withStore: (graphId, use) => this.graphContextStore.withStore(graphId, use),
      heartbeat,
    });
  }

  /** Refuse writes to a graph whose live store could not be repaired, until a repair succeeds. */
  private async refuseGraphWrites(graphId: string): Promise<void> {
    const refusal = new GraphRepairFailedError(graphId);
    await this.graphContextStore.refuseWrites(graphId, refusal);
    // A rollback, merge or import commits a version before it rebuilds the live store: refused there first.
    refuseVersionWrites(this.config.localExecution.dataDirectory, graphId, refusal);
  }

  private async repairLiveStores(heartbeat?: () => Promise<void>): Promise<void> {
    clearVersionWriteRefusals(this.config.localExecution.dataDirectory);
    // A deleted graph is checked when it is restored (`repairDeletedGraph`).
    const { graphs } = await this.graphRepository.findAll({ limit: Number.MAX_SAFE_INTEGER });
    const { rebuilt, adopted, versioned, failed } = await this.checkLiveStores(
      graphs.map((graph) => graph.id),
      heartbeat
    );
    // A store that could not be repaired may be stale: this process serves
    // its reads but refuses writes to it, which would build on what the head
    // no longer holds; the next start repairs it again.
    for (const graphId of failed) {
      await this.refuseGraphWrites(graphId);
    }
    const versionedGraphs = Object.keys(versioned);
    if (versionedGraphs.length > 0)
      console.warn(
        `Versioned what only the live store held in ${versionedGraphs.length} graph(s): ${versionedGraphs.join(', ')}`
      );
    if (rebuilt.length > 0)
      console.warn(
        `Rebuilt ${rebuilt.length} live store(s) that were behind their version head (each copied to backups/ first): ${rebuilt.join(', ')}`
      );
    if (adopted.length > 0)
      console.log(`Recorded the version head of ${adopted.length} live store(s) saved before it was recorded`);
    if (failed.length > 0)
      console.error(
        `Could not check ${failed.length} live store(s) against their version head; writes to them are refused until a restart repairs them: ${failed.join(', ')}`
      );
  }

  /**
   * Compare a graph's live store with every version the graph has had
   * (startup repair of a store from before the record, #56): what no version
   * ever held, to be committed as one version, and what a version held but the
   * head does not, which was deleted. Reads the whole history once, packs
   * included: a one-time cost per store from an older release.
   */
  private async planLiveOnly(graphId: string): Promise<LiveOnlyPlan> {
    const { eventRepository, arcRepository, causalService } = await this.graphScopedRepositories(graphId);
    const [events, arcs, allLinks, headEvents, headArcs, headLinks, history] = await Promise.all([
      eventRepository.findAll(),
      arcRepository.findAll(),
      causalService.getAllRelationships(),
      this.graphRepository.getHeadIds(graphId, 'event'),
      this.graphRepository.getHeadIds(graphId, 'arc'),
      this.graphRepository.getHeadIds(graphId, 'relationship'),
      this.graphRepository.getVersionHistory(graphId, Number.MAX_SAFE_INTEGER, 0),
    ]);
    const links = allLinks as StoredCausalRelationship[];
    const ever = { event: new Set(headEvents), arc: new Set(headArcs), relationship: new Set(headLinks) };
    for (const version of history.versions) {
      for (const change of [...version.changes.added, ...version.changes.modified, ...version.changes.deleted]) {
        if (change.type === 'event' || change.type === 'arc' || change.type === 'relationship')
          ever[change.type].add(change.id);
      }
    }
    const inHead = { event: new Set(headEvents), arc: new Set(headArcs), relationship: new Set(headLinks) };
    const newEvents = events.filter((event) => !ever.event.has(event.id));
    const newArcs = arcs.filter((arc) => !ever.arc.has(arc.id));
    const unversionedLinks = links.filter((link) => !ever.relationship.has(link.id));
    // A link is committed only if both its events will be in the head.
    const endpoints = new Set([...headEvents, ...newEvents.map((event) => event.id)]);
    const newLinks = unversionedLinks.filter(
      (link) => endpoints.has(link.cause_event_id) && endpoints.has(link.effect_event_id)
    );
    const committed = new Set(newLinks);
    const leftOut = unversionedLinks.filter((link) => !committed.has(link)).map((link) => link.id);
    const deletedInHistory = [
      ...events.filter((event) => ever.event.has(event.id) && !inHead.event.has(event.id)).map((event) => event.id),
      ...arcs.filter((arc) => ever.arc.has(arc.id) && !inHead.arc.has(arc.id)).map((arc) => arc.id),
      ...links
        .filter((link) => ever.relationship.has(link.id) && !inHead.relationship.has(link.id))
        .map((link) => link.id),
    ];
    const unversioned = [
      ...newEvents.map((event) => event.id),
      ...newArcs.map((arc) => arc.id),
      ...unversionedLinks.map((link) => link.id),
    ];

    // What the head holds that the store lacks, and what both hold but say differently.
    const live = {
      event: new Set(events.map((e) => e.id)),
      arc: new Set(arcs.map((a) => a.id)),
      relationship: new Set(links.map((l) => l.id)),
    };
    const missingFromStore = [
      ...headEvents.filter((id) => !live.event.has(id)),
      ...headArcs.filter((id) => !live.arc.has(id)),
      ...headLinks.filter((id) => !live.relationship.has(id)),
    ];
    const differsFromHead: string[] = [];
    const compare = async (type: 'event' | 'arc' | 'relationship', entities: Array<{ id: string }>): Promise<void> => {
      const shared = entities.filter((entity) => inHead[type].has(entity.id));
      const held = await this.graphRepository.getHeadEntities(
        graphId,
        type,
        shared.map((entity) => entity.id)
      );
      for (const entity of shared) {
        const head = held[entity.id];
        if (!head || liveDiffersFromHead(type, entity as never, head)) differsFromHead.push(entity.id);
      }
    };
    await compare('event', events);
    await compare('arc', arcs);
    await compare('relationship', links);

    const commit = async (): Promise<void> => {
      if (unversioned.length === 0) return;
      const pairs = new Map<
        string,
        { cause_event_id: string; effect_event_id: string; live: StoredCausalRelationship[] }
      >();
      for (const link of newLinks) {
        const key = `${link.cause_event_id}\u0000${link.effect_event_id}`;
        const pair = pairs.get(key) ?? {
          cause_event_id: link.cause_event_id,
          effect_event_id: link.effect_event_id,
          live: [],
        };
        pair.live.push(link);
        pairs.set(key, pair);
      }
      const parentOf = (arc: { metadata?: Record<string, unknown> }): string | null =>
        typeof arc.metadata?.parentArcId === 'string' ? arc.metadata.parentArcId : null;
      await this.graphWriteVersioningService.recordBatch(
        graphId,
        {
          events: new Map(newEvents.map((event) => [event.id, event])),
          arcs: new Map(newArcs.map((arc) => [arc.id, arc])),
          links: [...pairs.values()],
          parents: new Map(newArcs.map((arc) => [arc.id, parentOf(arc)] as const)),
        },
        [],
        { announceIfNotVersioned: false, summary: 'Kept what the live store held at startup' }
      );
    };
    return { unversioned, leftOut, deletedInHistory, missingFromStore, differsFromHead, commit };
  }

  /**
   * Cleanup all services and close connections
   */
  async cleanup(): Promise<void> {
    console.log('Cleaning up service container...');
    // First: the stores a running copy writes to are about to close. Such a
    // copy now records nothing, and the next start removes what it made (#47).
    stopCopies();
    this.liveStoreCheck?.stop();

    try {
      // Stop Phase 1 I/O services
      if (this._jobService) {
        this._jobService.stop();
      }
      if (this._jobRepository) {
        this._jobRepository.stop();
      }

      // Stop Phase 3: Authentication services
      if (this._rateLimitService) {
        this._rateLimitService.stop();
      }

      // Stop generation jobs first: a job writes to the live stores and then
      // commits a version, so one still running while the stores are flushed and
      // evicted could write to a store nothing will flush again, or leave the
      // version tree behind the live store. Bounded, so a hung model call cannot
      // hold the shutdown; an aborted job writes nothing more either way.
      if (this._generationJobService) {
        await this._generationJobService.shutdown();
      }

      // Shut down graph-scoped live stores so pending writes are saved and
      // their backup timers cleared before the process tears down.
      if (this._graphContextStore) {
        await this._graphContextStore.evictAll();
      }

      // Close database connections
      await this.databaseManager.close();

      console.log('Service container cleaned up successfully');
    } catch (error) {
      console.error('Error during service container cleanup:', error);
      throw error;
    }
  }

  /**
   * Whether the service can answer requests (`GET /health`).
   *
   * Readiness is what the routes actually need (#84): the database (or, in
   * local execution, the local store) answers, Redis answers in cloud mode,
   * the data directory is writable (graph metadata, versions, jobs and keys
   * are files there in every mode), and the API key store loads. It used to
   * require every lazily created singleton too, and the routes never create
   * the global repositories (they use graph-scoped ones), so a local server
   * answered 503 for ever. `services` still says which singletons exist, for
   * diagnosis, but no longer decides the status.
   */
  async getHealthStatus(): Promise<{
    status: 'healthy' | 'unhealthy';
    checks: { database: boolean; cache: boolean; dataDirectory: boolean; apiKeys: boolean; graphIndex: boolean };
    services: Record<string, boolean>;
    database: { neo4j: boolean; redis: boolean };
    /** Which storage the server runs on: files (`local`) or Neo4j and Redis (`cloud`). */
    mode: 'local' | 'cloud';
    /** Cloud mode: whether Neo4j and the versions agree, as the check at startup found it. It does not decide the status. */
    liveStore?: LiveStoreStatus;
    timestamp: string;
  }> {
    const dbHealth = await this.databaseManager.healthCheck();
    const local = this.databaseManager instanceof LocalDatabaseManager;

    const dataDirectory = await fs.promises.access(this.config.localExecution.dataDirectory, fs.constants.W_OK).then(
      () => true,
      () => false
    );
    // Loaded once (a key file that cannot be read fails it), then probed each
    // time: a folder or file that has since become unusable fails it too.
    const apiKeys = await this.authService.initialize().then(
      () => this.apiKeyRepository.probe(),
      (error: unknown) => {
        console.error('Health check: the API key store did not load:', error);
        return false;
      }
    );

    const checks = {
      database: dbHealth.neo4j,
      // Local execution keeps its cache in process; only cloud mode needs Redis.
      cache: local ? true : dbHealth.redis,
      dataDirectory,
      apiKeys,
      // A damaged list of graphs: every graph is on disk, and none can be listed.
      graphIndex: await this.graphRepository.indexIsReadable(),
    };

    const services = {
      temporalService: !!this._temporalService,
      causalService: !!this._causalService,
      inferenceService: !!this._inferenceService,
      graphCopyService: !!this._graphCopyService,
      validationService: !!this._validationService,
      cacheInvalidationService: !!this._cacheInvalidationService,
      databaseOptimizationService: !!this._databaseOptimizationService,
      eventRepository: !!this._eventRepository,
      arcRepository: !!this._arcRepository,
      // Phase 1 I/O services
      graphService: !!this._graphService,
      exportService: !!this._exportService,
      jobService: !!this._jobService,
      graphRepository: !!this._graphRepository,
      versionRepository: !!this._versionRepository,
      jobRepository: !!this._jobRepository,
      // Phase 3: Authentication services
      authService: !!this._authService,
      rateLimitService: !!this._rateLimitService,
      apiKeyRepository: !!this._apiKeyRepository,
    };

    return {
      status: Object.values(checks).every(Boolean) ? 'healthy' : 'unhealthy',
      checks,
      services,
      database: {
        neo4j: dbHealth.neo4j,
        redis: dbHealth.redis,
      },
      mode: local ? 'local' : 'cloud',
      ...(this.liveStoreCheck ? { liveStore: this.liveStoreCheck.status() } : {}),
      timestamp: new Date().toISOString(),
    };
  }
}

/**
 * The container as seen by request handlers: the full container minus every
 * process-wide, globally-scoped data-reading surface.
 *
 * Omitted: the two global live-store repositories (`eventRepository`,
 * `arcRepository`); `temporalService`, which is constructed from those global
 * repositories and so selects global events/arcs; `causalService`, which is
 * constructed without a store and so resolves the global `LocalGraphStore`; and
 * `databaseManager`, whose `getGraphStore()`/session expose the same global
 * store. Handlers obtain graph-bound repositories and services from
 * `req.container.graphScopedRepositories(req.graphId)` instead.
 *
 * This raises the cost of an unscoped read from "accidental" to "deliberate",
 * but it does NOT make one impossible. These escapes remain, and none is a type
 * error:
 *   1. the exported module-level `getContainer()` returns the full `Container`,
 *      so `getContainer().eventRepository` compiles with no cast;
 *   2. a handler may cast `req.container` back to `Container`; and
 *   3. `graphCopyService` stays on this type. It is constructed from the global
 *      `databaseManager` session, so it reads global data, but graph copy is
 *      inherently cross-graph and there is no graph-scoped replacement today.
 *      Removing it would break the copy route (`graphs.ts`) rather than fix a
 *      leak, so it is a documented known hole instead of a silent one.
 * No `Omit` can close (1), because the accessor is deliberately shared with
 * non-request contexts (CLI paths, tests). Closing it fully would require
 * removing or graph-scoping that module-level accessor, which is a follow-on.
 * What this type does guarantee is that a handler cannot reach global data by
 * accident through the container it is handed. A cast that reaches an unscoped
 * repository is a deliberate, visible act rather than a silent leak.
 */
export type RequestContainer = Omit<
  Container,
  'eventRepository' | 'arcRepository' | 'temporalService' | 'causalService' | 'databaseManager'
>;

/**
 * Global container instance
 */
let container: Container | null = null;

/**
 * Initialize the global container
 */
export function initializeContainer(
  databaseManager: DatabaseManager | LocalDatabaseManager,
  config: AppConfig
): Container {
  container = new Container(databaseManager, config);
  return container;
}

/**
 * Get the global container instance
 */
export function getContainer(): Container {
  if (!container) {
    throw new Error('Container not initialized. Call initializeContainer first.');
  }
  return container;
}

/**
 * Cleanup the global container
 */
export async function cleanupContainer(): Promise<void> {
  if (container) {
    await container.cleanup();
    container = null;
  }
}
