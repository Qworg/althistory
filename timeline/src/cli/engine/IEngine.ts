import type { MergeOptions, MergeOutcome } from './mergeGraphs';
import {
  HealthInfo,
  GraphSummaryDto,
  CalendarChangeDto,
  CalendarChangeOptions,
  EventDto,
  ArcDto,
  CausalRelationshipDto,
  IngestTextOptions,
  IngestUrlOptions,
  IngestWikidataOptions,
  IngestResultDto,
  GenerateTimelineOptions,
  GenerateBranchOptions,
  GenerateExpandOptions,
  GenerateSimulateOptions,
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
import type { CausalPathsResult } from '../utils/causalPaths';
import type { CalendarInput, GraphStorage } from '../../models/Graph';

/**
 * What a caller can ask of a generation run: to hear how it is going, and to be
 * able to stop it. A run writes as it goes, so what was written when it is
 * stopped stays written.
 */
export interface GenerationRunHooks {
  onProgress?: (progress: {
    /** 0 to 100. */
    progress: number;
    phase: string;
    /** One line a person can read: "Writing events (3 of 8)". */
    message: string;
    graphId?: string;
    source?: 'model' | 'template';
  }) => void;
  /** Aborting asks the run to stop before its next write. */
  signal?: AbortSignal;
}

export interface IEngine {
  readonly mode: 'direct' | 'remote';

  // System
  getHealth(): Promise<HealthInfo>;
  shutdown(): Promise<void>;
  /**
   * Write what this engine holds in memory to the files it works on, without
   * closing anything. Only an engine that works on the files has anything to
   * flush; a remote one has nothing in memory.
   */
  flush?(): Promise<void>;

  // Graph CRUD & Versioning
  /** The graphs; with `deleted`, only the deleted ones, which can be restored. */
  listGraphs(options?: { deleted?: boolean }): Promise<GraphSummaryDto[]>;
  createGraph(name: string, description?: string, calendar?: CalendarInput): Promise<GraphSummaryDto>;
  /**
   * Give a graph its own calendars (a set, or the earlier form), or remove
   * them with `null`. Refused with `CALENDAR_CHANGES_DATES` when its dates
   * would read differently and `options` does not say what to do about it.
   */
  setGraphCalendar(
    id: string,
    calendar: CalendarInput | null,
    options?: CalendarChangeOptions
  ): Promise<CalendarChangeDto>;
  getGraph(id: string): Promise<GraphSummaryDto>;
  /** The graph's versions, newest first. */
  listVersions(id: string, limit?: number): Promise<{ versions: VersionDto[]; total: number }>;
  /** What the graph takes on disk. */
  getGraphStorage(id: string): Promise<GraphStorage>;
  /** `version` ("2" or "v2") is the version the branch starts from; the newest without it. */
  branchGraph(id: string, name: string, version?: string): Promise<GraphSummaryDto>;
  /** Merge `sourceId` into `targetId`; refused (a `CLIError`) rather than choosing a side (see `mergeGraphs.ts`). */
  mergeGraph(sourceId: string, targetId: string, options?: MergeOptions): Promise<MergeOutcome>;
  diffGraph(sourceId: string, targetId: string): Promise<Record<string, unknown>>;
  /** `version` is "2" or "v2"; anything else is refused. The rollback is itself a new version. */
  rollbackGraph(
    id: string,
    version: string
  ): Promise<{ success: boolean; restoredVersion: string; currentVersion: string }>;
  /** The graph can be restored until it is permanently deleted. */
  deleteGraph(id: string): Promise<void>;
  restoreGraph(id: string): Promise<GraphSummaryDto>;
  /** Remove a deleted graph for good; `name` is its name, which guards against a wrong id. */
  /** `complete` is false when some of the graph's files could not be removed; the same call again tries them. */
  deleteGraphPermanently(id: string, name: string): Promise<{ complete: boolean }>;

  // Event CRUD
  createEvent(
    graphId: string,
    data: {
      description: string;
      timestamp: string;
      actor?: string;
      target?: string;
      importance?: number;
      metadata?: Record<string, unknown>;
    }
  ): Promise<EventDto>;
  listEvents(
    graphId: string,
    filters?: { actor?: string; search?: string; from?: string; to?: string }
  ): Promise<EventDto[]>;
  getEvent(graphId: string, eventId: string): Promise<EventDto>;
  updateEvent(
    graphId: string,
    eventId: string,
    data: Partial<{ description: string; timestamp: string; actor?: string; target?: string }>
  ): Promise<EventDto>;
  deleteEvent(graphId: string, eventId: string): Promise<void>;

  // Arc CRUD
  createArc(
    graphId: string,
    data: { name: string; startTime: string; endTime: string; description?: string; parentArcId?: string }
  ): Promise<ArcDto>;
  listArcs(graphId: string): Promise<ArcDto[]>;
  getArc(graphId: string, arcId: string): Promise<ArcDto>;
  updateArc(
    graphId: string,
    arcId: string,
    data: Partial<{ name: string; startTime: string; endTime: string; description: string; parentArcId: string | null }>
  ): Promise<ArcDto>;
  deleteArc(graphId: string, arcId: string): Promise<void>;
  /** Put an event inside an arc, by recording the arc on the event. */
  assignEventToArc(graphId: string, eventId: string, arcId: string): Promise<EventDto>;

  // Causal Relationships
  /** `reasoning` is the link's evidence and is required: a missing or blank one is refused. */
  createCausalLink(
    graphId: string,
    data: { causeId: string; effectId: string; weight?: number; type?: string; reasoning?: string }
  ): Promise<CausalRelationshipDto>;
  listCausalLinks(graphId: string): Promise<CausalRelationshipDto[]>;
  /** By its two events (the oldest link between them), by its id alone, or by both. */
  deleteCausalLink(
    graphId: string,
    causeId: string | undefined,
    effectId: string | undefined,
    linkId?: string
  ): Promise<void>;
  findCausalPaths(graphId: string, fromId: string, toId: string, maxDepth?: number): Promise<CausalPathsResult>;

  // Ingestion & Generation
  ingestText(graphId: string | undefined, text: string, options: IngestTextOptions): Promise<IngestResultDto>;
  ingestUrl(graphId: string | undefined, url: string, options: IngestUrlOptions): Promise<IngestResultDto>;
  ingestWikidata(graphId: string | undefined, options: IngestWikidataOptions): Promise<IngestResultDto>;
  /** Extractions staged in the app for review. An engine working on the files stages none. */
  listIngestionJobs(): Promise<IngestionJobDto[]>;
  getIngestionReview(jobId: string): Promise<IngestionReviewDto>;
  approveIngestion(jobId: string, options: ApproveIngestionOptions): Promise<ImportResultDto>;
  generateTimeline(options: GenerateTimelineOptions, hooks?: GenerationRunHooks): Promise<GenerationResultDto>;
  generateBranch(options: GenerateBranchOptions, hooks?: GenerationRunHooks): Promise<GenerationResultDto>;
  generateExpand(options: GenerateExpandOptions, hooks?: GenerationRunHooks): Promise<GenerationResultDto>;
  generateSimulate(options: GenerateSimulateOptions): Promise<GenerationResultDto>;

  // Validation & Export
  validateGraph(graphId: string, strict?: boolean, autoRepair?: boolean): Promise<ValidationReportDto>;
  exportGraph(graphId: string, format?: ExportFormat, outputPath?: string): Promise<ExportResultDto>;
  importGraph(
    contentOrPath: string,
    options?: { strategy?: 'skip' | 'overwrite' | 'rename'; graphId?: string }
  ): Promise<ImportResultDto>;
}
