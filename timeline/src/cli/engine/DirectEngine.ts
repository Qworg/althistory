import { type UnreadableInDiff, comparable, unreadableField } from './unreadable';
import { mergeGraphs, type MergeOptions, type MergeOutcome } from './mergeGraphs';
import { ArcHierarchyService, momentText } from '@/services/ArcHierarchyService';
import { linkToDelete, readLinkName } from '@/services/GraphWriteVersioningService';
import { assertEventPlacement, confidenceProblem, isScore, metadataProblem, placedEvent } from '@/services/entityRules';
import { calendarMark, withGraphWrite } from '@/utils/graphWriteLock';
import type { GraphScopedRepositories } from '@/container';
import {
  CausalParadoxError,
  GraphBeingCopiedError,
  NotFoundError,
  TemporalConstraintError,
  ValidationError,
} from '@/utils/errors';
import { IEngine, type GenerationRunHooks } from './IEngine';
import { LINK_EVIDENCE_REQUIRED, readLinkEvidence } from '@/utils/linkEvidence';
import type { GenerationHooks } from '../generator/GenerationHooks';
import {
  HealthInfo,
  GraphSummaryDto,
  CalendarChangeDto,
  CalendarChangeOptions,
  EventDto,
  ArcDto,
  CausalRelationshipDto,
  IngestTextOptions,
  IngestResultDto,
  SkippedRelationship,
  GenerateTimelineOptions,
  GenerateBranchOptions,
  GenerationResultDto,
  ValidationReportDto,
  ExportFormat,
  ExportResultDto,
  ImportResultDto,
  VersionDto,
  IngestionJobDto,
  IngestionReviewDto,
  ApproveIngestionOptions,
} from '../types';
import { parseVersionArgument } from '../utils/argumentChecks';
import { type CausalPathsResult, findPaths } from '../utils/causalPaths';
import { checkImportShape } from '../utils/importShape';
import { readDocumentArgument } from '../utils/userPath';
import { GraphValidator, CrossGraphLookup } from '../validation/GraphValidator';
import { exportResult } from '../export/GraphExporter';
import type { ExportOptions } from '@/services/ExportService';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GraphImporter } from '../export/GraphImporter';
import { loadConfig, initializeDatabaseManager } from '@/utils';
import { initializeContainer, cleanupContainer, getContainer, Container } from '@/container';
import { CLIError, ExitCode, NotFoundErrorCLI, ValidationErrorCLI } from '../utils/exitCodes';
import { overTextLimits, SEARCH_TEXT_LIMIT } from '@/utils/inputLimits';

/** For a write given these dates: where they are instants (ISO 8601), the graph's calendars must stay those they were read with. */
function instantsRead(graphId: string, ...dates: Array<string | undefined>): { datesReadAt?: number } {
  return dates.some((date) => date !== undefined && parseIsoInstant(date.trim()))
    ? { datesReadAt: calendarMark(graphId) }
    : {};
}

/** The graph an ingest writes into: the one `-g` named, or a new one it makes once the text is read and checked. */
interface IngestTarget {
  graphId?: string;
  graphName?: string;
  fallbackName: string;
  /** The graph's `calendarMark` when the text's dates were read with its calendars. */
  datesReadAt?: number;
}

/** A link type the app does not know is refused, not stored as something else. */
function checkLinkType(type: string): void {
  if (!['direct', 'indirect', 'contributory'].includes(type)) {
    throw new ValidationErrorCLI(`type must be one of direct, indirect, contributory (got "${type}")`);
  }
}

/** A URL nothing could be read from is the caller's mistake (exit 2), as through the app. */
function checkWebUrl(url: string): void {
  let parsed: URL | undefined;
  try {
    parsed = new URL(url);
  } catch {
    // Not a URL at all.
  }
  if (!parsed || !/^https?:$/.test(parsed.protocol) || !/[.:]/.test(parsed.hostname)) {
    throw new ValidationErrorCLI(`"${url}" is not a web page address (give an http or https URL)`);
  }
}

/** Refuse text over its length limit, as the HTTP routes do (#86). */
function refuseOverTextLimits(
  data: Record<string, unknown>,
  fields: readonly ('name' | 'description' | 'actor' | 'target' | 'evidence')[]
): void {
  const problems = overTextLimits(data, fields);
  if (problems.length > 0) throw new ValidationErrorCLI(problems.join('; '));
}
import { Event, UpdateEventRequest } from '@/models';
import { CausalRelationship, CausalRelationshipType } from '@/models/relationships';
import { TextExtractor } from '@/services/ingestion/TextExtractor';
import { WikipediaExtractor } from '@/services/ingestion/WikipediaExtractor';
import { WikidataExtractor } from '@/services/ingestion/WikidataExtractor';
import { WebDocumentExtractor, isWikipediaUrl } from '@/services/ingestion/WebDocumentExtractor';
import { PublicWebHttpClient } from '@/services/ingestion/publicWebHttp';
import { mergeExtractionResults } from '@/services/ingestion/mergeExtractions';
import { describeUnread } from '@/services/ingestion/unread';
import { extractionMethodOf } from '@/services/ingestion/IngestionOrchestrator';
import { FetchHttpClient, PoliteHttpClient, HttpClient } from '@/services/ingestion/http';
import { createLLMClient, describeLLMError } from '@/services/llm';
import { clusterEventsIntoArcs } from '../generator/arcClustering';
import { TimelineGenerator } from '../generator/TimelineGenerator';
import { ExtractionResult } from '@/services/ingestion/types';
import {
  DroppedRowCounts,
  countDropped,
  describeDroppedRows,
  mergeDroppedRows,
} from '@/services/ingestion/droppedRows';
import { IngestUrlOptions, IngestWikidataOptions, GenerateExpandOptions, GenerateSimulateOptions } from '../types';
import { toGenerationResultDto } from './simulationMapper';
import type { SimulationRequest } from '@/services/SimulationService';
import { isTemporalInversion } from '@/utils/causalOrder';
import { SUGGESTION_PAIR_BUDGET } from '@/services/InferenceService';
import { formatTypedDate } from '@/utils/historicalDate';
import {
  addInstantMs,
  calendarIn,
  calendarSetInstructions,
  parseIsoInstant,
  compareInstants,
  type WorldCalendarSet,
  toInstant,
  dateCalendarOf,
  datePrecisionMetadata,
  datePrecisionOf,
  formatHistoricalDateAt,
} from '@althistory/calendar';
import type { CalendarInput, GraphStorage } from '../../models/Graph';
import { needsCalendar, precisionMetadata, readAgentTimestamp, withNewDatePrecision } from '../utils/timestamps';
import type { IGraph } from '@/models/Graph';
import { validateCausalRelationshipFields } from '@/services/CausalService';
import { deferLiveStoreSaves } from '@/utils/LocalGraphStore';
import { RepairLockHeldError } from '@/services/liveStoreRepair';

export interface DirectEngineOptions {
  /**
   * The HTTP client the ingestion extractors use.
   *
   * The default fetches the web. A test injects a client backed by recorded
   * fixtures, so the ingestion tests never touch the network.
   */
  httpClient?: HttpClient;
}

/**
 * A graph record as the CLI's summary shape, with the newest version of its
 * history: `none` when it has none, `unknown` when it cannot be read, so one
 * damaged graph does not hide the others.
 */
async function toGraphSummary(container: Container, graph: IGraph): Promise<GraphSummaryDto> {
  const currentVersion = await container.versionRepository.getLatestVersion(graph.id).then(
    (head) => (head ? `v${head.version}` : 'none'),
    () => 'unknown'
  );
  return {
    id: graph.id,
    name: graph.name,
    description: graph.description,
    currentVersion,
    parentGraphId: graph.parentGraphId,
    branchPointVersion: typeof graph.branchPoint === 'number' ? `v${graph.branchPoint}` : undefined,
    createdAt: graph.createdAt,
    updatedAt: graph.updatedAt,
    ...(graph.status === 'active' ? {} : { status: graph.status }),
    ...(graph.deleted ? { deletedAt: graph.deleted.at } : {}),
    ...((await container.graphService.deletedParentOf(graph)) ? { parentDeleted: true } : {}),
    ...(graph.calendar ? { calendar: graph.calendar } : {}),
  };
}

/** The generator's hooks for what a caller of the engine asked for. */
function toGeneratorHooks(hooks: GenerationRunHooks | undefined): GenerationHooks {
  if (!hooks) return {};
  const { onProgress, signal } = hooks;
  return {
    signal,
    onProgress: onProgress
      ? (p) =>
          onProgress({
            progress: Math.round(p.fraction * 100),
            phase: p.phase,
            message: p.message,
            ...(p.graphId !== undefined ? { graphId: p.graphId } : {}),
            ...(p.source !== undefined ? { source: p.source } : {}),
          })
      : undefined,
  };
}

/** What a result says when a provider was asked for by name and its key is not set. */
function missingKey(provider: 'openai' | 'anthropic', instead: string): string {
  return `--provider ${provider} was asked for, but ${provider === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY'} is not set: ${instead}`;
}

/** A generation result that says so when the provider asked for had no key, and the template wrote the events. */
function withMissingKey(
  result: GenerationResultDto,
  llmClient: unknown,
  provider: 'openai' | 'anthropic' | undefined
): GenerationResultDto {
  if (llmClient || !provider || result.modelError) return result;
  return { ...result, modelError: missingKey(provider, 'the template wrote the events') };
}

export class DirectEngine implements IEngine {
  readonly mode = 'direct' as const;
  private containerPromise?: Promise<Container>;
  private readonly httpClient?: HttpClient;

  constructor(options: DirectEngineOptions = {}) {
    this.httpClient = options.httpClient;
  }

  private async getInitializedContainer(): Promise<Container> {
    if (!this.containerPromise) {
      this.containerPromise = (async () => {
        try {
          return getContainer();
        } catch {
          // Set local execution mode for standalone CLI execution
          process.env.LOCAL_EXECUTION_ENABLED = 'true';
          const config = loadConfig();
          const databaseManager = await initializeDatabaseManager(config.database);
          const container = initializeContainer(databaseManager, config);
          // The live stores are repaired under a lock on the data directory.
          // An app starting on it repairs them before it listens, so a CLI
          // that found no app may meet that repair: it then writes nothing,
          // rather than writing to stores being rebuilt under it.
          try {
            // No admin key is made (and printed) for a command that asked for none;
            // the app makes it when it first starts.
            await container.initialize({ whenRepairLocked: 'fail', createAdminKey: false });
          } catch (error) {
            if (error instanceof RepairLockHeldError) {
              throw new CLIError(error.message, ExitCode.GENERAL_ERROR, 'REPAIR_IN_PROGRESS');
            }
            throw error;
          }
          return container;
        }
      })();
    }
    return this.containerPromise;
  }

  public async getContainer(): Promise<Container> {
    return this.getInitializedContainer();
  }

  /** "Not found" (exit 4), naming the graph, for one that does not exist or was deleted. */
  private async requireGraph(id: string): Promise<void> {
    const container = await this.getInitializedContainer();
    await container.graphService.requireGraph(id).catch((error) => this.refuseGraph(error, id));
  }

  /** The repositories of a graph that exists. */
  private async scopedTo(id: string): Promise<GraphScopedRepositories> {
    const container = await this.getInitializedContainer();
    return container.existingGraphRepositories(id).catch((error) => this.refuseGraph(error, id));
  }

  /** The service's refusal of a graph, as the CLI answers it. */
  private refuseGraph(error: unknown, id: string): never {
    if (error instanceof NotFoundError) throw new NotFoundErrorCLI(`Graph not found: ${id}`);
    if (error instanceof GraphBeingCopiedError)
      throw new CLIError(error.message, ExitCode.GENERAL_ERROR, 'GRAPH_BEING_COPIED');
    throw error;
  }

  /**
   * Refuse an event the write would leave where it does not fit: in an arc the
   * graph does not hold, or outside the arc's span, unless it already was
   * (`entityRules.ts`, the rule every door applies).
   */
  private async requirePlacement(
    graphId: string,
    scoped: GraphScopedRepositories,
    event: Parameters<typeof placedEvent>[0],
    before?: Event
  ): Promise<void> {
    try {
      await assertEventPlacement(
        { arcRepository: scoped.arcRepository, when: async () => momentText(await this.calendarOf(graphId)) },
        placedEvent(event),
        before && placedEvent(before)
      );
    } catch (error) {
      if (error instanceof ValidationError || error instanceof TemporalConstraintError)
        throw new ValidationErrorCLI(error.message);
      throw error;
    }
  }

  /**
   * Save every live store without evicting it. Each write is saved before it
   * returns, but a multi-entity command saves once when it ends (see
   * `deferLiveStoreSaves`); this saves whatever one still running has written,
   * so a second reader of the files (the app, starting while this process
   * works) reads it too. Does nothing before the first call has opened a
   * container.
   */
  async flush(): Promise<void> {
    if (!this.containerPromise) return;
    const container = await this.containerPromise;
    await container.graphContextStore.saveAll();
  }

  async shutdown(): Promise<void> {
    try {
      await cleanupContainer();
    } catch {
      // Ignore errors on shutdown
    }
  }

  async getHealth(): Promise<HealthInfo> {
    const container = await this.getInitializedContainer();
    let graphsCount = 0;
    try {
      const result = await container.graphService.listGraphs({ limit: 1000, offset: 0 });
      graphsCount = result.total;
    } catch {
      // Graphs count optional
    }

    return {
      status: 'healthy',
      mode: 'local',
      executionMode: 'direct',
      uptimeSeconds: process.uptime(),
      graphsCount,
    };
  }

  async listGraphs(options?: { deleted?: boolean }): Promise<GraphSummaryDto[]> {
    const container = await this.getInitializedContainer();
    const status = options?.deleted ? ('deleted' as const) : undefined;
    const result = await container.graphService.listGraphs({ status, limit: 1000, offset: 0 });
    return Promise.all(result.graphs.map((g) => toGraphSummary(container, g)));
  }

  async createGraph(name: string, description?: string, calendar?: CalendarInput): Promise<GraphSummaryDto> {
    const container = await this.getInitializedContainer();
    const created = await container.graphService.createGraph({
      name,
      description,
      calendar,
    });
    return toGraphSummary(container, created);
  }

  async listVersions(id: string, limit = 50): Promise<{ versions: VersionDto[]; total: number }> {
    const container = await this.getInitializedContainer();
    const { versions, total } = await container.graphService.getVersionHistory(id, limit, 0);
    return {
      total,
      versions: versions.map((v) => ({
        version: `v${v.version}`,
        timestamp: v.timestamp,
        operation: v.operation,
        ...(v.description ? { description: v.description } : {}),
        ...(v.label ? { label: v.label } : {}),
      })),
    };
  }

  async getGraphStorage(id: string): Promise<GraphStorage> {
    const container = await this.getInitializedContainer();
    return container.graphService.getStorage(id);
  }

  async setGraphCalendar(
    id: string,
    calendar: CalendarInput | null,
    { dryRun, ...options }: CalendarChangeOptions = {}
  ): Promise<CalendarChangeDto> {
    const container = await this.getInitializedContainer();
    if (dryRun) {
      const calendarChange = await container.graphService.previewCalendarChange(id, { calendar, ...options });
      const graph = await container.graphService.getGraph(id);
      return { ...(await toGraphSummary(container, graph)), dryRun, calendarChange };
    }
    const updated = await container.graphService.updateGraph(id, { calendar, ...options });
    return toGraphSummary(container, updated);
  }

  async getGraph(id: string): Promise<GraphSummaryDto> {
    const container = await this.getInitializedContainer();
    const graph = await container.graphService.getGraph(id);
    if (!graph) {
      throw new NotFoundErrorCLI(`Graph not found: ${id}`);
    }
    return toGraphSummary(container, graph);
  }

  async branchGraph(id: string, name: string, version?: string): Promise<GraphSummaryDto> {
    const from = version === undefined ? undefined : parseVersionArgument(version);
    const container = await this.getInitializedContainer();
    const branched = await container.graphService.branchGraph(id, {
      name,
      ...(from === undefined ? {} : { version: from }),
    });
    return toGraphSummary(container, branched);
  }

  async mergeGraph(sourceId: string, targetId: string, options?: MergeOptions): Promise<MergeOutcome> {
    const container = await this.getInitializedContainer();
    return mergeGraphs((request) => container.graphService.mergeGraph(targetId, request), sourceId, options);
  }

  async diffGraph(sourceId: string, targetId: string): Promise<Record<string, unknown>> {
    const container = await this.getInitializedContainer();
    await this.requireGraph(sourceId);
    await this.requireGraph(targetId);
    const unreadable: UnreadableInDiff = { source: [], target: [] };
    const sourceData = await container.graphRepository.checkout(sourceId, undefined, { unreadable: unreadable.source });
    const targetData = await container.graphRepository.checkout(targetId, undefined, { unreadable: unreadable.target });
    const compared = comparable(unreadable);
    for (const kind of ['events', 'arcs', 'relationships'] as const) {
      for (const data of [sourceData, targetData]) {
        for (const id of Object.keys(data[kind])) if (!compared(kind, id)) delete data[kind][id];
      }
    }

    const sourceEvents = Object.keys(sourceData.events);
    const targetEvents = Object.keys(targetData.events);
    const addedEvents = targetEvents.filter((id) => !sourceData.events[id]);
    const deletedEvents = sourceEvents.filter((id) => !targetData.events[id]);
    const modifiedEvents = targetEvents.filter(
      (id) => sourceData.events[id] && JSON.stringify(sourceData.events[id]) !== JSON.stringify(targetData.events[id])
    );

    return {
      sourceGraphId: sourceId,
      targetGraphId: targetId,
      events: {
        added: addedEvents.length,
        modified: modifiedEvents.length,
        deleted: deletedEvents.length,
        addedIds: addedEvents,
        deletedIds: deletedEvents,
        modifiedIds: modifiedEvents,
      },
      arcs: {
        added: Object.keys(targetData.arcs).filter((id) => !sourceData.arcs[id]).length,
        deleted: Object.keys(sourceData.arcs).filter((id) => !targetData.arcs[id]).length,
      },
      relationships: {
        added: Object.keys(targetData.relationships).filter((id) => !sourceData.relationships[id]).length,
        deleted: Object.keys(sourceData.relationships).filter((id) => !targetData.relationships[id]).length,
      },
      ...unreadableField(unreadable),
    };
  }

  async rollbackGraph(
    id: string,
    version: string
  ): Promise<{ success: boolean; restoredVersion: string; currentVersion: string }> {
    const versionNum = parseVersionArgument(version);
    const container = await this.getInitializedContainer();
    await this.requireGraph(id);
    const versionRef = await container.graphService.rollbackGraph(id, versionNum);
    return { success: true, restoredVersion: `v${versionNum}`, currentVersion: `v${versionRef.version}` };
  }

  async deleteGraph(id: string): Promise<void> {
    const container = await this.getInitializedContainer();
    await container.graphService.deleteGraph(id);
  }

  async restoreGraph(id: string): Promise<GraphSummaryDto> {
    const container = await this.getInitializedContainer();
    return toGraphSummary(container, await container.graphService.restoreGraph(id));
  }

  async deleteGraphPermanently(id: string, name: string): Promise<{ complete: boolean }> {
    const container = await this.getInitializedContainer();
    return container.graphService.deleteGraphPermanently(id, name);
  }

  async createEvent(...[graphId, data]: Parameters<IEngine['createEvent']>): ReturnType<IEngine['createEvent']> {
    return withGraphWrite(graphId, () => this.createEventNow(graphId, data), instantsRead(graphId, data.timestamp));
  }

  private async createEventNow(
    graphId: string,
    data: {
      description: string;
      timestamp: string;
      actor?: string;
      target?: string;
      importance?: number;
      metadata?: Record<string, unknown>;
    }
  ): Promise<EventDto> {
    refuseOverTextLimits(data, ['description', 'actor', 'target']);
    const container = await this.getInitializedContainer();
    const scoped = await this.scopedTo(graphId);
    const read = readAgentTimestamp(data.timestamp, await this.worldCalendarFor(graphId, data.timestamp));
    const badMetadata = metadataProblem(data.metadata) ?? confidenceProblem(data);
    if (badMetadata) throw new ValidationErrorCLI(badMetadata);
    const event = {
      description: data.description,
      timestamp: toInstant(read.iso),
      actor: data.actor || 'Unknown',
      target: data.target || 'None',
      metadata: { importance: data.importance ?? 1, ...precisionMetadata(read), ...(data.metadata || {}) },
    };
    await this.requirePlacement(graphId, scoped, event);

    const created = await scoped.eventRepository.create(event);

    try {
      await container.graphWriteVersioningService.recordEvent(graphId, created, 'create');
    } catch {
      // Best-effort in direct mode
    }

    return {
      id: created.id,
      graphId,
      description: created.description,
      timestamp: created.timestamp.toISOString(),
      actor: created.actor,
      target: created.target,
      ...(created.metadata && Object.keys(created.metadata).length > 0 ? { metadata: created.metadata } : {}),
    };
  }

  async listEvents(
    graphId: string,
    filters?: { actor?: string; search?: string; from?: string; to?: string }
  ): Promise<EventDto[]> {
    await this.getInitializedContainer();
    const scoped = await this.scopedTo(graphId);
    let events = await scoped.eventRepository.findAll();

    if (filters?.actor) {
      // The exact name, as `GET /api/events?actor=` matches it, so both modes answer alike.
      const actor = filters.actor.trim();
      events = events.filter((e) => e.actor === actor);
    }
    // As `GET /api/events?q=` searches: the description, the actor or the target, in any case;
    // and refused past the length the route refuses, so both engines answer alike.
    const search = filters?.search?.trim();
    if (search && search.length > SEARCH_TEXT_LIMIT) {
      throw new ValidationErrorCLI(`--search is at most ${SEARCH_TEXT_LIMIT} characters`);
    }
    const needle = search?.toLowerCase();
    if (needle) {
      events = events.filter((e) =>
        [e.description, e.actor, e.target].some((field) => field.toLowerCase().includes(needle))
      );
    }
    // Read as every date an agent gives is (in a world, its notation too): a
    // "to" of a day, month or year is its last moment.
    const bound = async (text: string | undefined, edge: 'start' | 'end') =>
      text ? toInstant(readAgentTimestamp(text, await this.worldCalendarFor(graphId, text), edge).iso) : undefined;
    const fromTime = await bound(filters?.from, 'start');
    const toTime = await bound(filters?.to, 'end');
    // As the API refuses a range that ends before it starts.
    if (fromTime && toTime && compareInstants(fromTime, toTime) > 0) {
      throw new ValidationErrorCLI('startTime must be before endTime');
    }
    if (fromTime) events = events.filter((e) => compareInstants(e.timestamp, fromTime) >= 0);
    if (toTime) events = events.filter((e) => compareInstants(e.timestamp, toTime) <= 0);

    return events.map((e) => ({
      id: e.id,
      graphId,
      description: e.description,
      timestamp: e.timestamp.toISOString(),
      actor: e.actor,
      target: e.target,
      // The arc an event is in (`arcId`) and its date precision live here.
      ...(e.metadata && Object.keys(e.metadata).length > 0 ? { metadata: e.metadata } : {}),
    }));
  }

  async getEvent(graphId: string, eventId: string): Promise<EventDto> {
    await this.getInitializedContainer();
    const scoped = await this.scopedTo(graphId);
    const event = await scoped.eventRepository.findById(eventId);
    if (!event) {
      throw new NotFoundErrorCLI(`Event not found: ${eventId} in graph ${graphId}`);
    }
    return {
      id: event.id,
      graphId,
      description: event.description,
      timestamp: event.timestamp.toISOString(),
      actor: event.actor,
      target: event.target,
      ...(event.metadata && Object.keys(event.metadata).length > 0 ? { metadata: event.metadata } : {}),
    };
  }

  async updateEvent(
    ...[graphId, eventId, data]: Parameters<IEngine['updateEvent']>
  ): ReturnType<IEngine['updateEvent']> {
    return withGraphWrite(
      graphId,
      () => this.updateEventNow(graphId, eventId, data),
      instantsRead(graphId, data.timestamp)
    );
  }

  private async updateEventNow(
    graphId: string,
    eventId: string,
    data: Partial<{ description: string; timestamp: string; actor?: string; target?: string }>
  ): Promise<EventDto> {
    refuseOverTextLimits(data, ['description', 'actor', 'target']);
    const container = await this.getInitializedContainer();
    const scoped = await this.scopedTo(graphId);
    const updatePayload: UpdateEventRequest = {};
    if (data.description !== undefined) updatePayload.description = data.description;
    if (data.actor !== undefined) updatePayload.actor = data.actor;
    if (data.target !== undefined) updatePayload.target = data.target;
    if (data.timestamp !== undefined) {
      const read = readAgentTimestamp(data.timestamp, await this.worldCalendarFor(graphId, data.timestamp));
      updatePayload.timestamp = toInstant(read.iso);
      const existing = await scoped.eventRepository.findById(eventId);
      if (existing) {
        updatePayload.metadata = withNewDatePrecision(existing.metadata, read);
        // A new date must not put a cause after its effect, as the API refuses (#59).
        try {
          await scoped.causalService.assertRetimingKeepsCausalOrder(
            existing,
            updatePayload.timestamp,
            updatePayload.metadata
          );
        } catch (error) {
          if (error instanceof CausalParadoxError) throw new ValidationErrorCLI(error.message);
          throw error;
        }
        // Nor may it leave the event outside the arc it is in.
        const moved = { ...existing.toJSON(), ...updatePayload };
        await this.requirePlacement(graphId, scoped, moved, existing);
      }
    }

    const before = (await scoped.eventRepository.findById(eventId)) ?? undefined;
    const updated = await scoped.eventRepository.update(eventId, updatePayload);
    if (!updated) {
      throw new NotFoundErrorCLI(`Event not found: ${eventId}`);
    }

    const warnings: string[] = [];
    try {
      await container.graphWriteVersioningService.recordEvent(graphId, updated, 'update', { before, warnings });
    } catch {
      // Best-effort
    }

    return {
      id: updated.id,
      graphId,
      description: updated.description,
      timestamp: updated.timestamp.toISOString(),
      actor: updated.actor,
      target: updated.target,
      ...(updated.metadata && Object.keys(updated.metadata).length > 0 ? { metadata: updated.metadata } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  async deleteEvent(...[graphId, eventId]: Parameters<IEngine['deleteEvent']>): ReturnType<IEngine['deleteEvent']> {
    return withGraphWrite(graphId, () => this.deleteEventNow(graphId, eventId));
  }

  private async deleteEventNow(graphId: string, eventId: string): Promise<void> {
    const container = await this.getInitializedContainer();
    const scoped = await this.scopedTo(graphId);
    const versioning = container.graphWriteVersioningService;
    if (!(await scoped.eventRepository.delete(eventId))) {
      // One that only the version head names is taken out of it, as the API does.
      if (!(await versioning.headNames(graphId, 'event', eventId)))
        throw new NotFoundErrorCLI(`Event not found: ${eventId}`);
      return versioning.recordDeletion(graphId, 'event', eventId);
    }

    // Versioned as the API's delete is: the event, its links and the
    // pressures' evidence that named it go from the head too (#81), or the
    // graph's export would still hold them.
    try {
      await versioning.recordDeletion(graphId, 'event', eventId);
    } catch {
      // Best-effort, as the other writes here
    }
  }

  async createArc(...[graphId, data]: Parameters<IEngine['createArc']>): ReturnType<IEngine['createArc']> {
    return withGraphWrite(
      graphId,
      () => this.createArcNow(graphId, data),
      instantsRead(graphId, data.startTime, data.endTime)
    );
  }

  private async createArcNow(
    graphId: string,
    data: { name: string; startTime: string; endTime: string; description?: string; parentArcId?: string }
  ): Promise<ArcDto> {
    refuseOverTextLimits(data, ['name', 'description']);
    const container = await this.getInitializedContainer();
    const scoped = await this.scopedTo(graphId);
    // Read as the event tools read a time, and as the remote engine reads it.
    const start = toInstant(
      readAgentTimestamp(data.startTime, await this.worldCalendarFor(graphId, data.startTime)).iso
    );
    const end = toInstant(
      readAgentTimestamp(data.endTime, await this.worldCalendarFor(graphId, data.endTime), 'end').iso
    );
    if (compareInstants(start, end) > 0) {
      throw new ValidationErrorCLI(`Arc startTime (${data.startTime}) must precede endTime (${data.endTime})`);
    }

    // A child arc sits one level below the arc it belongs to, which has to exist.
    let level = 0;
    if (data.parentArcId) {
      const parent = await scoped.arcRepository.findById(data.parentArcId);
      if (!parent) throw new NotFoundErrorCLI(`Parent arc not found: ${data.parentArcId}`);
      level = parent.level + 1;
    }

    const created = await scoped.arcRepository.create({
      name: data.name,
      description: data.description || '',
      start_time: start,
      end_time: end,
      level,
      metadata: data.parentArcId ? { parentArcId: data.parentArcId } : {},
    });

    try {
      await container.graphWriteVersioningService.recordArc(graphId, created, 'create');
    } catch {
      // Best-effort in direct mode
    }

    return {
      id: created.id,
      graphId,
      name: created.name,
      description: created.description,
      startTime: created.start_time.toISOString(),
      endTime: created.end_time.toISOString(),
      parentArcId: data.parentArcId,
      level: created.level,
    };
  }

  async updateArc(...[graphId, arcId, data]: Parameters<IEngine['updateArc']>): ReturnType<IEngine['updateArc']> {
    return withGraphWrite(
      graphId,
      () => this.updateArcNow(graphId, arcId, data),
      instantsRead(graphId, data.startTime, data.endTime)
    );
  }

  private async updateArcNow(
    graphId: string,
    arcId: string,
    data: Partial<{ name: string; startTime: string; endTime: string; description: string; parentArcId: string | null }>
  ): Promise<ArcDto> {
    refuseOverTextLimits(data, ['name', 'description']);
    const container = await this.getInitializedContainer();
    const scoped = await this.scopedTo(graphId);
    if (!(await scoped.arcRepository.findById(arcId))) {
      throw new NotFoundErrorCLI(`Arc not found: ${arcId} in graph ${graphId}`);
    }
    const read = async (text: string, edge: 'start' | 'end') =>
      toInstant(readAgentTimestamp(text, await this.worldCalendarFor(graphId, text), edge).iso);
    const updates = {
      ...(data.name !== undefined ? { name: data.name } : {}),
      ...(data.description !== undefined ? { description: data.description } : {}),
      ...(data.startTime !== undefined ? { start_time: await read(data.startTime, 'start') } : {}),
      ...(data.endTime !== undefined ? { end_time: await read(data.endTime, 'end') } : {}),
      // The hierarchy's field; null takes the arc out of its parent.
      ...(data.parentArcId !== undefined ? { parent_arc_id: data.parentArcId } : {}),
    };
    const warnings: string[] = [];
    const updated = await new ArcHierarchyService(container.graphWriteVersioningService)
      .updateArc(
        graphId,
        { arcRepository: scoped.arcRepository, eventRepository: scoped.eventRepository },
        arcId,
        updates,
        warnings
      )
      .catch((error) => {
        if (error instanceof ValidationError || error instanceof TemporalConstraintError)
          throw new ValidationErrorCLI(error.message);
        throw error;
      });
    if (!updated) throw new NotFoundErrorCLI(`Arc not found: ${arcId} in graph ${graphId}`);
    return { ...(await this.getArc(graphId, arcId)), ...(warnings.length > 0 ? { warnings } : {}) };
  }

  async listArcs(graphId: string): Promise<ArcDto[]> {
    await this.getInitializedContainer();
    const scoped = await this.scopedTo(graphId);
    const arcs = await scoped.arcRepository.findAll();
    return arcs.map((a) => ({
      id: a.id,
      graphId,
      name: a.name,
      description: a.description,
      startTime: a.start_time.toISOString(),
      endTime: a.end_time.toISOString(),
      parentArcId: (a.metadata?.parentArcId as string) || undefined,
      level: a.level,
    }));
  }

  async getArc(graphId: string, arcId: string): Promise<ArcDto> {
    await this.getInitializedContainer();
    const scoped = await this.scopedTo(graphId);
    const arc = await scoped.arcRepository.findById(arcId);
    if (!arc) {
      throw new NotFoundErrorCLI(`Arc not found: ${arcId} in graph ${graphId}`);
    }
    return {
      id: arc.id,
      graphId,
      name: arc.name,
      description: arc.description,
      startTime: arc.start_time.toISOString(),
      endTime: arc.end_time.toISOString(),
      parentArcId: (arc.metadata?.parentArcId as string) || undefined,
      level: arc.level,
    };
  }

  async deleteArc(...[graphId, arcId]: Parameters<IEngine['deleteArc']>): ReturnType<IEngine['deleteArc']> {
    return withGraphWrite(graphId, () => this.deleteArcNow(graphId, arcId));
  }

  private async deleteArcNow(graphId: string, arcId: string): Promise<void> {
    const container = await this.getInitializedContainer();
    const scoped = await this.scopedTo(graphId);
    // Its child arcs move up to its parent (or to the top), and the delete is
    // versioned as the API's is: left alone, the version head kept the arc.
    const { deleted } = await new ArcHierarchyService(container.graphWriteVersioningService)
      .deleteArc(graphId, { arcRepository: scoped.arcRepository, eventRepository: scoped.eventRepository }, arcId)
      .catch((error) => {
        // A child that would not fit its new parent refuses the delete.
        if (error instanceof ValidationError || error instanceof TemporalConstraintError)
          throw new ValidationErrorCLI(error.message);
        throw error;
      });
    if (!deleted) {
      throw new NotFoundErrorCLI(`Arc not found: ${arcId} in graph ${graphId}`);
    }
  }

  /**
   * Put an event inside an arc.
   *
   * The arc is recorded on the event's metadata, which is where the
   * validator, the exporters and the dot renderer look for it.
   */
  async assignEventToArc(
    ...[graphId, eventId, arcId]: Parameters<IEngine['assignEventToArc']>
  ): ReturnType<IEngine['assignEventToArc']> {
    return withGraphWrite(graphId, () => this.assignEventToArcNow(graphId, eventId, arcId));
  }

  private async assignEventToArcNow(graphId: string, eventId: string, arcId: string): Promise<EventDto> {
    const container = await this.getInitializedContainer();
    const scoped = await this.scopedTo(graphId);

    const event = await scoped.eventRepository.findById(eventId);
    if (!event) {
      throw new NotFoundErrorCLI(`Event not found: ${eventId} in graph ${graphId}`);
    }
    const arc = await scoped.arcRepository.findById(arcId);
    if (!arc) {
      throw new NotFoundErrorCLI(`Arc not found: ${arcId} in graph ${graphId}`);
    }

    const metadata = { ...(event.metadata || {}), arcId };
    await this.requirePlacement(graphId, scoped, { ...event.toJSON(), metadata }, event);
    const updated = await scoped.eventRepository.update(eventId, { metadata });
    if (!updated) {
      throw new NotFoundErrorCLI(`Event not found: ${eventId}`);
    }

    const warnings: string[] = [];
    try {
      await container.graphWriteVersioningService.recordEvent(graphId, updated, 'update', { before: event, warnings });
    } catch {
      // Best effort
    }

    return {
      id: updated.id,
      graphId,
      description: updated.description,
      timestamp: updated.timestamp.toISOString(),
      actor: updated.actor,
      target: updated.target,
      // Its date's precision and calendar, so it is shown as it was given (and the arc it is now in).
      metadata: updated.metadata,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  async createCausalLink(
    ...[graphId, data]: Parameters<IEngine['createCausalLink']>
  ): ReturnType<IEngine['createCausalLink']> {
    return withGraphWrite(graphId, () => this.createCausalLinkNow(graphId, data));
  }

  private async createCausalLinkNow(
    graphId: string,
    data: { causeId: string; effectId: string; weight?: number; type?: string; reasoning?: string }
  ): Promise<CausalRelationshipDto> {
    if (data.type !== undefined) checkLinkType(data.type);
    // Every link says why: refused before anything is read.
    const evidence = readLinkEvidence(data.reasoning);
    if (evidence === undefined) throw new ValidationErrorCLI(LINK_EVIDENCE_REQUIRED);
    if (data.weight !== undefined && !isScore(data.weight)) {
      throw new ValidationErrorCLI('The weight of a link must be a number between 0 and 1');
    }

    const container = await this.getInitializedContainer();
    const scoped = await this.scopedTo(graphId);

    // Verify temporal constraint: the cause may not follow the effect
    const cause = await scoped.eventRepository.findById(data.causeId);
    const effect = await scoped.eventRepository.findById(data.effectId);
    if (!cause) throw new NotFoundErrorCLI(`Cause event not found: ${data.causeId}`);
    if (!effect) throw new NotFoundErrorCLI(`Effect event not found: ${data.effectId}`);

    if (isTemporalInversion(cause.timestamp, effect.timestamp)) {
      // In a world, each by what happened and its date as the world writes it; else as it was typed ("1871", "44 BCE").
      const calendar = await this.calendarOf(graphId);
      const named = (
        end: string,
        event: { description: string; timestamp: Date; metadata?: Record<string, unknown> }
      ) =>
        calendar
          ? `${end} "${event.description}" (${formatHistoricalDateAt(event.timestamp, datePrecisionOf(event.metadata), 'en-US', calendar, dateCalendarOf(event.metadata))})`
          : `${end} timestamp (${formatTypedDate(event.timestamp, datePrecisionOf(event.metadata))})`;
      throw new ValidationErrorCLI(
        `Temporal ordering violation: ${named('cause', cause)} must not be after ${named('effect', effect)}`
      );
    }

    const rel: CausalRelationship = {
      weight: data.weight ?? 1.0,
      evidence,
      confidence: 1.0,
      relationship_type: (data.type as CausalRelationshipType) || 'direct',
    };

    const created = await scoped.causalService.createCausalLink(cause, effect, rel);

    try {
      await container.graphWriteVersioningService.recordRelationship(graphId, created, 'create');
    } catch {
      // Best effort
    }

    return {
      id: created.id,
      graphId,
      causeId: created.cause_event_id,
      effectId: created.effect_event_id,
      weight: created.weight,
      type: created.relationship_type,
      reasoning: created.evidence,
    };
  }

  async listCausalLinks(graphId: string): Promise<CausalRelationshipDto[]> {
    await this.getInitializedContainer();
    const scoped = await this.scopedTo(graphId);
    const rels = await scoped.causalService.getAllRelationships();
    return rels.map((r) => ({
      id: r.id,
      graphId,
      causeId: r.cause_event_id,
      effectId: r.effect_event_id,
      weight: r.weight,
      type: r.relationship_type,
      reasoning: r.evidence,
    }));
  }

  async deleteCausalLink(
    ...[graphId, causeId, effectId, linkId]: Parameters<IEngine['deleteCausalLink']>
  ): ReturnType<IEngine['deleteCausalLink']> {
    return withGraphWrite(graphId, () => this.deleteCausalLinkNow(graphId, causeId, effectId, linkId));
  }

  private async deleteCausalLinkNow(
    graphId: string,
    causeId: string | undefined,
    effectId: string | undefined,
    linkId: string | undefined
  ): Promise<void> {
    const container = await this.getInitializedContainer();
    const scoped = await this.scopedTo(graphId);
    const versioning = container.graphWriteVersioningService;
    const { headOnly, pair } = await linkToDelete(
      versioning,
      scoped.causalService,
      graphId,
      readLinkName(causeId, effectId, linkId)
    );
    if (headOnly !== undefined) return versioning.recordDeletion(graphId, 'relationship', headOnly);
    const deletedId = await scoped.causalService.deleteCausalLink(pair.cause_event_id, pair.effect_event_id, linkId);
    // Versioned as the API's delete is, or a rollback or an export would
    // still hold the link.
    try {
      await versioning.recordDeletion(graphId, 'relationship', deletedId);
    } catch {
      // Best-effort, as the other writes here
    }
  }

  async findCausalPaths(graphId: string, fromId: string, toId: string, maxDepth?: number): Promise<CausalPathsResult> {
    const scoped = await this.scopedTo(graphId);
    const fromEvent = await scoped.eventRepository.findById(fromId);
    if (!fromEvent) throw new NotFoundErrorCLI(`Event not found: ${fromId}`);
    const toEvent = await scoped.eventRepository.findById(toId);
    if (!toEvent) throw new NotFoundErrorCLI(`Event not found: ${toId}`);

    const rels = await scoped.causalService.getAllRelationships();
    const links = rels.map((r) => ({ causeId: r.cause_event_id, effectId: r.effect_event_id }));
    return findPaths(links, fromId, toId, maxDepth);
  }

  async listIngestionJobs(): Promise<IngestionJobDto[]> {
    return [];
  }

  async getIngestionReview(jobId: string): Promise<IngestionReviewDto> {
    throw new NotFoundErrorCLI(
      `Ingestion job not found: ${jobId}. Jobs are staged in a running app; without it, ingest writes at once.`
    );
  }

  async approveIngestion(jobId: string, _options: ApproveIngestionOptions): Promise<ImportResultDto> {
    await this.getIngestionReview(jobId);
    throw new Error('unreachable');
  }

  /** Every entity an ingest makes is saved to the live store once, when it is done (#56). */
  private persistExtractedEntities(
    target: IngestTarget,
    extracted: ExtractionResult,
    options: {
      groupArcs?: boolean;
      inferCauses?: boolean;
      minConfidence?: number;
      includeAssumedEra?: boolean;
      dryRun?: boolean;
    }
  ): Promise<IngestResultDto> {
    const persist = () => deferLiveStoreSaves(() => this.persistExtractedEntitiesNow(target, extracted, options));
    return target.graphId && !options.dryRun
      ? withGraphWrite(target.graphId, persist, { datesReadAt: target.datesReadAt })
      : persist();
  }

  private async persistExtractedEntitiesNow(
    target: IngestTarget,
    extracted: ExtractionResult,
    options: {
      groupArcs?: boolean;
      inferCauses?: boolean;
      minConfidence?: number;
      includeAssumedEra?: boolean;
      dryRun?: boolean;
    }
  ): Promise<IngestResultDto> {
    const container = await this.getInitializedContainer();
    const minConf = options.minConfidence ?? 0;
    // A row with no date (a world's sentence the patterns cannot date) is for a reviewer; here it is reported.
    const dated = extracted.events.filter((e) => e.timestamp);
    const confident = dated.filter((e) => e.confidence >= minConf);
    // There is no review here to confirm a year with no BC or AD, so it is not written unasked.
    const events = options.includeAssumedEra ? confident : confident.filter((e) => !e.eraAssumed);
    const assumed = confident.length - events.length;
    const leftOut =
      assumed > 0
        ? {
            eraAssumed: assumed,
            note:
              `${assumed} ${assumed === 1 ? 'event was' : 'events were'} left out: the year has no BC or AD. ` +
              'Include them with --include-assumed-era (MCP: includeAssumedEra).',
          }
        : undefined;
    const unread = describeUnread(extracted);
    // The events --min-confidence removed are part of what was left out, so the report accounts for every result.
    const belowConfidence: DroppedRowCounts = {};
    for (const e of dated)
      if (e.confidence < minConf) countDropped(belowConfidence, 'below-confidence', e.source.wikidataId ?? '');
    const droppedRows = mergeDroppedRows(extracted.droppedRows, describeDroppedRows(belowConfidence));
    let arcs = [...extracted.arcs];
    const relationships = [...extracted.relationships];
    // A world's days are its own length: the arcs below are padded, and the links' windows counted, in them.
    // A graph the ingest is to make has no calendar yet.
    const calendar = target.graphId ? await this.calendarOf(target.graphId) : undefined;
    const dayMs = calendar ? calendarIn(calendar).dayMs : 24 * 60 * 60 * 1000;

    // Group into arcs if requested and not already present
    if (options.groupArcs && arcs.length === 0 && events.length > 0) {
      arcs = clusterEventsIntoArcs(events, events[0].source, { calendar });
    }

    // Infer causes if requested and not already present
    if (options.inferCauses && relationships.length === 0 && events.length >= 2) {
      const tempEvents = events.map(
        (e) =>
          new Event({
            id: e.tempId,
            description: e.description,
            timestamp: toInstant(e.timestamp),
            actor: e.actor || 'Unknown',
            target: e.target || 'None',
          })
      );
      // The ten most confident, as before the service stopped cutting its answer to ten.
      const suggestions = container.inferenceService.suggestCausalLinks(tempEvents, calendar, {
        limit: 10,
        maxPairs: SUGGESTION_PAIR_BUDGET,
      });
      for (const s of suggestions) {
        relationships.push({
          tempId: `rel-${s.cause_event_id}-${s.effect_event_id}`,
          causeEventTempId: s.cause_event_id,
          effectEventTempId: s.effect_event_id,
          weight: s.suggested_relationship.weight,
          confidence: s.suggested_relationship.confidence,
          reasoning: s.reasoning,
          source: events[0].source,
          selected: true,
        });
      }
    }

    // The text limits every write door applies (#86), as the server's ingest
    // review reports them: an event or an arc over one is refused before
    // anything is written, in a dry run too. (A link over its limit is skipped,
    // as any link the causal service refuses is.)
    // Each event is named by its place in the extraction, before --min-confidence filtered it.
    const overLimits = [
      ...events.flatMap((e) =>
        overTextLimits({ ...e }, ['description', 'actor', 'target'], `events[${extracted.events.indexOf(e)}].`)
      ),
      ...arcs.flatMap((a, i) => overTextLimits({ ...a }, ['name', 'description'], `arcs[${i}].`)),
    ];
    if (overLimits.length > 0) {
      throw new ValidationErrorCLI(
        `The extraction holds text over its limit, so nothing was written: ${overLimits.join('; ')}`
      );
    }

    // Only now, with the text read and checked, is a new graph made: a failed
    // extraction or a refusal above leaves no empty graph behind.
    const targetGraphId = await this.resolveTargetGraph(
      target.graphId,
      target.graphName,
      target.fallbackName,
      options.dryRun
    );

    if (options.dryRun) {
      // The dry run has to count what the real run would create, or the two
      // disagree. The real run skips a link whose cause follows its effect,
      // and a link the server would refuse, so the dry run skips those too.
      const timestampsByTempId = new Map<string, Date>();
      for (const event of events) {
        timestampsByTempId.set(event.tempId, toInstant(event.timestamp));
      }

      const creatableRelationships = relationships.filter((r) => {
        const causeTime = timestampsByTempId.get(r.causeEventTempId);
        const effectTime = timestampsByTempId.get(r.effectEventTempId);
        if (!causeTime || !effectTime) return false;
        if (isTemporalInversion(causeTime, effectTime)) return false;
        return (
          validateCausalRelationshipFields({
            weight: r.weight ?? 1.0,
            evidence: r.reasoning || '',
            confidence: r.confidence ?? 1.0,
            relationship_type: 'direct',
          }).length === 0
        );
      });

      return {
        graphId: targetGraphId,
        eventsCreated: events.length,
        arcsCreated: arcs.length,
        relationshipsCreated: creatableRelationships.length,
        dryRun: true,
        ...(leftOut ? { leftOut } : {}),
        ...(droppedRows ? { droppedRows } : {}),
        ...(unread ? { unread } : {}),
        ...(extracted.llmError ? { llmError: extracted.llmError } : {}),
        entities: {
          events: events.map((e) => ({
            id: e.tempId,
            graphId: targetGraphId,
            description: e.description,
            timestamp: e.timestamp,
            actor: e.actor,
            target: e.target,
            metadata: {
              ...datePrecisionMetadata({ precision: e.datePrecision ?? 'day', calendar: e.dateCalendar }),
              extractionMethod: extractionMethodOf(e.source.type),
              // A year nobody gave an era: say so, as the review does.
              ...(e.eraAssumed ? { eraAssumed: e.eraAssumed } : {}),
            },
          })),
          arcs: arcs.map((a) => ({
            id: a.tempId,
            graphId: targetGraphId,
            name: a.name,
            description: a.description,
            startTime: a.start_time,
            endTime: a.end_time,
          })),
          // The links the real run would create, so that the preview and
          // the run agree.
          relationships: creatableRelationships.map((r) => ({
            id: r.tempId,
            graphId: targetGraphId,
            causeId: r.causeEventTempId,
            effectId: r.effectEventTempId,
            weight: r.weight,
            reasoning: r.reasoning,
          })),
        },
      };
    }

    // Real persistence:
    const scoped = await container.graphScopedRepositories(targetGraphId);
    const tempIdToRealEvent = new Map<string, Event>();
    const createdEventDtos: EventDto[] = [];

    for (const e of events) {
      const created = await scoped.eventRepository.create({
        description: e.description,
        timestamp: toInstant(e.timestamp),
        actor: e.actor || 'Unknown',
        target: e.target || 'None',
        // A month or a year the text gave, and the calendar it was given in (Req 16), as the server's ingestion keeps them.
        metadata: {
          ...datePrecisionMetadata({ precision: e.datePrecision ?? 'day', calendar: e.dateCalendar }),
          extractionMethod: extractionMethodOf(e.source.type),
          // A year nobody gave an era: say so, as the review does.
          ...(e.eraAssumed ? { eraAssumed: e.eraAssumed } : {}),
        },
      });
      tempIdToRealEvent.set(e.tempId, created);
      try {
        await container.graphWriteVersioningService.recordEvent(targetGraphId, created, 'create');
      } catch {
        // Best effort
      }
      createdEventDtos.push({
        id: created.id,
        graphId: targetGraphId,
        description: created.description,
        timestamp: created.timestamp.toISOString(),
        actor: created.actor,
        target: created.target,
        metadata: created.metadata,
      });
    }

    const createdArcDtos: ArcDto[] = [];
    for (const a of arcs) {
      const startTime = toInstant(a.start_time);
      let endTime = toInstant(a.end_time);
      if (compareInstants(startTime, endTime) >= 0) {
        endTime = addInstantMs(startTime, dayMs);
      }
      const created = await scoped.arcRepository.create({
        name: a.name,
        description: a.description || '',
        start_time: startTime,
        end_time: endTime,
        // An extracted arc names no parent, so it is top level: an arc with no parent is level 0.
        level: 0,
      });
      try {
        await container.graphWriteVersioningService.recordArc(targetGraphId, created, 'create');
      } catch {
        // Best effort
      }
      createdArcDtos.push({
        id: created.id,
        graphId: targetGraphId,
        name: created.name,
        description: created.description,
        startTime: created.start_time.toISOString(),
        endTime: created.end_time.toISOString(),
      });
    }

    const createdRelDtos: CausalRelationshipDto[] = [];
    const skippedRelationships: SkippedRelationship[] = [];
    for (const r of relationships) {
      const cause = tempIdToRealEvent.get(r.causeEventTempId);
      const effect = tempIdToRealEvent.get(r.effectEventTempId);
      // The rule the whole project uses: the cause may not follow the
      // effect, but it may happen at the same moment.
      if (cause && effect && !isTemporalInversion(cause.timestamp, effect.timestamp)) {
        const linkRel: CausalRelationship = {
          weight: r.weight ?? 1.0,
          evidence: r.reasoning || '',
          confidence: r.confidence ?? 1.0,
          relationship_type: 'direct',
        };
        try {
          const created = await scoped.causalService.createCausalLink(cause, effect, linkRel);
          try {
            await container.graphWriteVersioningService.recordRelationship(targetGraphId, created, 'create');
          } catch {
            // Best effort
          }
          createdRelDtos.push({
            id: created.id,
            graphId: targetGraphId,
            causeId: created.cause_event_id,
            effectId: created.effect_event_id,
            weight: created.weight,
            reasoning: created.evidence,
          });
        } catch (error) {
          // One link that cannot be created -- a cycle, say -- must not throw
          // the whole ingest away half way through: the events and the arcs
          // are already stored. The link is skipped, and the ingest says
          // which ones it skipped.
          skippedRelationships.push({
            causeEventId: r.causeEventTempId,
            effectEventId: r.effectEventTempId,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    return {
      graphId: targetGraphId,
      eventsCreated: createdEventDtos.length,
      arcsCreated: createdArcDtos.length,
      relationshipsCreated: createdRelDtos.length,
      dryRun: false,
      entities: {
        events: createdEventDtos,
        arcs: createdArcDtos,
        relationships: createdRelDtos,
      },
      ...(skippedRelationships.length > 0 ? { skippedRelationships } : {}),
      ...(leftOut ? { leftOut } : {}),
      ...(droppedRows ? { droppedRows } : {}),
      ...(unread ? { unread } : {}),
      ...(extracted.llmError ? { llmError: extracted.llmError } : {}),
    };
  }

  /** The graph's world calendars, when text is not ISO 8601 and may be a world date; read only then. */
  private async worldCalendarFor(graphId: string, text: string): Promise<WorldCalendarSet | undefined> {
    return needsCalendar(text) ? this.calendarOf(graphId) : undefined;
  }

  /** The calendar of a stored graph; none for a dry run's placeholder or a missing graph. */
  private async calendarOf(graphId: string): Promise<WorldCalendarSet | undefined> {
    const container = await this.getInitializedContainer();
    const graph = await container.graphRepository.findById(graphId);
    return graph?.calendar;
  }

  /**
   * The graph an ingestion writes into.
   *
   * A dry run writes nothing, so it must not create a graph either: the
   * preview names the graph it would have written to, and the graph is only
   * created when the ingestion is committed.
   */
  private async resolveTargetGraph(
    graphId: string | undefined,
    graphName: string | undefined,
    fallbackName: string,
    dryRun: boolean | undefined
  ): Promise<string> {
    if (graphId) return graphId;
    if (dryRun) return `dry-run-${fallbackName.replace(/\s+/g, '-').toLowerCase()}`;
    const created = await this.createGraph(graphName || fallbackName);
    return created.id;
  }

  /**
   * Extract events from text in the mode the caller asked for.
   *
   * The three modes are three different things:
   *
   * - `pattern` reads the text with the deterministic extractor only;
   * - `llm` asks the model, and fails when no model is configured, when the
   *   request fails (with the provider's reason) or when the model found no
   *   events, rather than quietly reporting a pattern extraction as a model one;
   * - `hybrid` reads the text both ways and keeps the union, so a page the
   *   patterns miss still contributes its events. When the model's request
   *   fails, the pattern reading is kept and `llmError` says why the model's
   *   is missing.
   */
  private async extractText(
    text: string,
    extractor: TextExtractor,
    mode: 'pattern' | 'llm' | 'hybrid',
    calendar?: WorldCalendarSet
  ): Promise<ExtractionResult> {
    // Prose about an invented world dates things in the world's years; the
    // model is told how they are stored. Pattern extraction cannot read them:
    // told the calendar, it leaves every sentence undated, for the review.
    const context = calendar ? { instructions: calendarSetInstructions(calendar), calendar } : undefined;
    if (mode === 'pattern') {
      return extractor.extract({ text, useLLM: false }, context);
    }

    if (mode === 'llm') {
      let llmResult: ExtractionResult | null;
      try {
        llmResult = await extractor.extractWithLLM({ text }, context);
      } catch (error) {
        throw new CLIError(`LLM extraction failed: ${describeLLMError(error)}`, ExitCode.GENERAL_ERROR, 'LLM_FAILED');
      }
      if (!llmResult) {
        throw new ValidationErrorCLI(
          'LLM extraction is not available: no provider is configured. ' +
            'Set ANTHROPIC_API_KEY or OPENAI_API_KEY (and --provider to choose between them), or use --mode hybrid or pattern.'
        );
      }
      if (llmResult.events.length === 0) {
        throw new ValidationErrorCLI(
          'LLM extraction found no events in the text. Use --mode hybrid to add the pattern reading.'
        );
      }
      return llmResult;
    }

    let llmResult: ExtractionResult | null = null;
    let llmError: string | undefined;
    try {
      llmResult = await extractor.extractWithLLM({ text }, context);
    } catch (error) {
      llmError = describeLLMError(error);
    }
    const patternResult = await extractor.extract({ text, useLLM: false }, context);
    if (llmError) return { ...patternResult, llmError };
    if (!llmResult || llmResult.events.length === 0) return patternResult;
    // The model dates what the patterns could not: their undated rows would repeat its events.
    const datedOnly = { ...patternResult, events: patternResult.events.filter((event) => event.timestamp) };
    return mergeExtractionResults(datedOnly, llmResult);
  }

  async ingestText(graphId: string | undefined, text: string, options: IngestTextOptions): Promise<IngestResultDto> {
    if (graphId) await this.requireGraph(graphId);
    // The graph is made (without -g) only once the text has been read and checked.
    const target: IngestTarget = { graphId, graphName: options.graphName, fallbackName: 'Ingested Text History' };
    if (graphId) target.datesReadAt = calendarMark(graphId);
    const llmClient =
      options.mode !== 'pattern'
        ? createLLMClient({ provider: options.provider, model: options.model, temperature: options.temperature })
        : null;
    const extractor = new TextExtractor({ llmClient });
    const extractionResult = await this.extractText(
      text,
      extractor,
      options.mode || 'hybrid',
      // A new graph has no calendar yet.
      graphId ? await this.calendarOf(graphId) : undefined
    );
    // A provider asked for by name whose key is not set: the patterns read
    // the text alone, and the result says so rather than nothing.
    if (!llmClient && options.provider && options.mode !== 'pattern' && !extractionResult.llmError) {
      extractionResult.llmError = missingKey(options.provider, 'the text was read by pattern only');
    }
    return this.persistExtractedEntities(target, extractionResult, {
      ...options,
      groupArcs: options.groupArcs ?? options.enrichByDefault,
      inferCauses: options.inferCauses ?? options.enrichByDefault,
    });
  }

  async ingestUrl(graphId: string | undefined, url: string, options: IngestUrlOptions): Promise<IngestResultDto> {
    checkWebUrl(url);
    if (graphId) await this.requireGraph(graphId);
    const target: IngestTarget = { graphId, graphName: options.graphName, fallbackName: 'Web Document Ingestion' };
    const llmClient = createLLMClient({
      provider: options.provider,
      model: options.model,
      temperature: options.temperature,
    });
    const extractionResult = isWikipediaUrl(url)
      ? await new WikipediaExtractor({
          httpClient: this.httpClient ?? new PoliteHttpClient(new FetchHttpClient()),
        }).extract({
          url,
          options: {
            followLinks: options.followLinks,
            linkDepth: options.depth,
            maxPages: options.maxPages,
            linkFilter: options.filter,
          },
        })
      : await new WebDocumentExtractor({
          httpClient: this.httpClient ?? new PublicWebHttpClient(),
          llmClient,
        }).extract({ url });
    // (A Wikipedia page is read without a model, so a provider is not missed there.)
    if (!llmClient && options.provider && !isWikipediaUrl(url) && !extractionResult.llmError) {
      extractionResult.llmError = missingKey(options.provider, 'the page was read by pattern only');
    }
    return this.persistExtractedEntities(target, extractionResult, options);
  }

  async ingestWikidata(graphId: string | undefined, options: IngestWikidataOptions): Promise<IngestResultDto> {
    if (graphId) await this.requireGraph(graphId);
    const target: IngestTarget = { graphId, graphName: options.graphName, fallbackName: 'Wikidata Ingestion' };
    const extractor = new WikidataExtractor({
      httpClient: this.httpClient ?? new PoliteHttpClient(new FetchHttpClient()),
    });
    const queryType = options.sparql
      ? 'custom'
      : options.preset === 'person-timeline'
        ? 'person-timeline'
        : 'historical-events';
    const extractionResult = await extractor.extract({
      queryType,
      customQuery: options.sparql,
      limit: options.limit,
    });
    return this.persistExtractedEntities(target, extractionResult, options);
  }

  async generateTimeline(options: GenerateTimelineOptions, hooks?: GenerationRunHooks): Promise<GenerationResultDto> {
    const container = await this.getInitializedContainer();
    const llmClient = createLLMClient({
      provider: options.provider,
      model: options.model,
      temperature: options.temperature,
    });
    const generator = new TimelineGenerator({ llmClient });
    // Saved to the live store once, when the generation is done (#56).
    return withMissingKey(
      await deferLiveStoreSaves(() => generator.generateTimeline(options, container, toGeneratorHooks(hooks))),
      llmClient,
      options.provider
    );
  }

  async generateBranch(options: GenerateBranchOptions, hooks?: GenerationRunHooks): Promise<GenerationResultDto> {
    const container = await this.getInitializedContainer();
    await this.requireGraph(options.sourceGraphId);
    const llmClient = createLLMClient({
      provider: options.provider,
      model: options.model,
    });
    const generator = new TimelineGenerator({ llmClient });
    // Saved to the live store once, when the generation is done (#56).
    return withMissingKey(
      await deferLiveStoreSaves(() => generator.generateBranch(options, container, toGeneratorHooks(hooks))),
      llmClient,
      options.provider
    );
  }

  async generateExpand(options: GenerateExpandOptions, hooks?: GenerationRunHooks): Promise<GenerationResultDto> {
    const container = await this.getInitializedContainer();
    await this.requireGraph(options.graphId);
    if (options.arcId) await this.getArc(options.graphId, options.arcId);
    const llmClient = createLLMClient({
      provider: options.provider,
      model: options.model,
    });
    const generator = new TimelineGenerator({ llmClient });
    // Saved to the live store once, when the generation is done (#56).
    return withMissingKey(
      await deferLiveStoreSaves(() => generator.generateExpand(options, container, toGeneratorHooks(hooks))),
      llmClient,
      options.provider
    );
  }

  async generateSimulate(options: GenerateSimulateOptions): Promise<GenerationResultDto> {
    const container = await this.getInitializedContainer();
    // A graph that is not there is "not found", not a run that could not be recorded.
    await this.requireGraph(options.graphId);

    const request: SimulationRequest = {
      graphId: options.graphId,
      steps: options.steps,
      // Months of the graph's own calendar, stepped there (a world's are not 30.4 days).
      ...(options.timeAdvanceMonths !== undefined
        ? { step: { unit: 'month' as const, count: options.timeAdvanceMonths } }
        : {}),
      anchorEventId: options.anchorEventId,
      domain: options.domain,
      aggressiveness: options.aggressiveness,
      seedContext: options.seedContext,
    };

    // The engine validates and persists each milestone, so a direct run is the
    // same operation the HTTP route performs rather than a separate generator.
    const result = options.dryRun
      ? await container.simulationService.preview(request)
      : await container.simulationService.simulate(request);

    return toGenerationResultDto(result, 'Forward Simulation');
  }

  async validateGraph(graphId: string, strict?: boolean, autoRepair?: boolean): Promise<ValidationReportDto> {
    const container = await this.getInitializedContainer();
    const scoped = await this.scopedTo(graphId);
    const validator = new GraphValidator();
    const calendar = await this.calendarOf(graphId);
    // An auto-repair writes many entities: saved once, when it is done (#56).
    const validate = () =>
      validator.validate(graphId, scoped, {
        strict,
        autoRepair,
        crossGraphLookup: this.createCrossGraphLookup(graphId),
        calendar,
        // A repair of an arc's dates is judged and versioned like any edit of it.
        writeArc: (id, updates) =>
          new ArcHierarchyService(container.graphWriteVersioningService).updateArc(
            graphId,
            { arcRepository: scoped.arcRepository, eventRepository: scoped.eventRepository },
            id,
            updates
          ),
      });
    return autoRepair ? withGraphWrite(graphId, () => deferLiveStoreSaves(validate)) : validate();
  }

  /**
   * The lookup the validator uses to name the graph a broken reference points
   * into.
   *
   * The answer is cached, because a graph can hold hundreds of references to
   * the same missing arc and the answer is the same every time. The list of
   * the graphs is fetched once for the same reason: the lookup runs per
   * broken reference, and a scan of every graph per reference is work nobody
   * asked for.
   *
   * A failure is not cached: the list of the graphs is fetched again after a
   * failed request, and the answer for an entity is looked up again after a
   * failed one. A failed lookup is not an answer, and a failed lookup that
   * was cached would make every later lookup of the run fail as well.
   */
  private createCrossGraphLookup(graphId: string): CrossGraphLookup {
    const answers = new Map<string, Promise<string | undefined>>();
    let graphIds: Promise<string[]> | null = null;

    const otherGraphIds = (): Promise<string[]> => {
      if (!graphIds) {
        const attempt = this.getInitializedContainer()
          .then((container) => container.graphService.listGraphs({ limit: 1000, offset: 0 }))
          .then((result) => result.graphs.map((graph) => graph.id).filter((id) => id !== graphId));
        graphIds = attempt;
        attempt.catch(() => {
          if (graphIds === attempt) graphIds = null;
        });
      }
      return graphIds;
    };

    return (entityId: string): Promise<string | undefined> => {
      const cached = answers.get(entityId);
      if (cached) return cached;
      const answer = otherGraphIds().then(async (ids) => {
        const container = await this.getInitializedContainer();
        for (const id of ids) {
          const scoped = await container.graphScopedRepositories(id);
          const event = await scoped.eventRepository.findById(entityId);
          if (event) return id;
          const arc = await scoped.arcRepository.findById(entityId);
          if (arc) return id;
        }
        return undefined;
      });
      answers.set(entityId, answer);
      answer.catch(() => {
        if (answers.get(entityId) === answer) answers.delete(entityId);
      });
      return answer;
    };
  }

  /**
   * Export a graph in the format the caller asked for.
   *
   * The document is the server's: built by `ExportService`, as `GET
   * /api/export` builds it (in memory up to the entity threshold, streamed
   * to a file above it), so a direct export is the remote one, field for
   * field -- sources, pressures, cross-graph references and the version it
   * was read from included. The other formats are rendered from it, as the
   * remote engine renders them.
   */
  async exportGraph(graphId: string, format: ExportFormat = 'json', outputPath?: string): Promise<ExportResultDto> {
    const container = await this.getInitializedContainer();
    await this.requireGraph(graphId);
    const options: ExportOptions = { graphId, scope: 'full', includeProvenance: false };
    const service = container.exportService;
    let document: string;
    if ((await service.shouldUseAsyncExport(options)).useAsync) {
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'althistory-export-'));
      try {
        document = await fs.promises.readFile(
          await service.exportToFile(options, path.join(dir, 'export.json')),
          'utf8'
        );
      } finally {
        await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    } else {
      document = JSON.stringify((await service.exportGraph(options)).export);
    }
    return exportResult(graphId, format, document, outputPath);
  }

  async importGraph(
    contentOrPath: string,
    options?: { strategy?: 'skip' | 'overwrite' | 'rename'; graphId?: string }
  ): Promise<ImportResultDto> {
    const container = await this.getInitializedContainer();
    const importer = new GraphImporter();
    const content = await readDocumentArgument(contentOrPath);
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new ValidationErrorCLI('Import content must be valid JSON');
    }
    checkImportShape(parsed);
    // Saved to the live store once, when the import is done (#56).
    return deferLiveStoreSaves(() => importer.import(content, container, options));
  }
}
