import type { UnreadText } from '@/services/ingestion/unread';
/**
 * Types and interfaces for the Althistory CLI.
 */

import type { SimulationDomain } from '@/services/SimulationService';
import type { WorldCalendarSet } from '@althistory/calendar';
import type { CalendarChangeReport } from '@/services/calendarChange';
import type { DroppedRows } from '@/services/ingestion/types';
import type { ExportAdjustments } from '@/services/exportable';

export type OutputFormat = 'json' | 'ndjson' | 'markdown' | 'plain';

export interface GlobalCLIOptions {
  json?: boolean;
  ndjson?: boolean;
  plain?: boolean;
  markdown?: boolean;
  direct?: boolean;
  url?: string;
  apiKey?: string;
  quiet?: boolean;
  verbose?: boolean;
}

export interface CLIResponseEnvelope<T> {
  success: boolean;
  data?: T;
  error?: {
    code: string;
    message: string;
    details?: unknown;
  };
  meta: {
    mode: 'direct' | 'remote';
    timestamp: string;
    durationMs?: number;
    graphId?: string;
  };
}

export interface HealthInfo {
  status: 'healthy' | 'unhealthy' | 'degraded';
  mode: 'local' | 'cloud';
  executionMode: 'direct' | 'remote';
  uptimeSeconds?: number;
  activeGraph?: string;
  graphsCount?: number;
}

export interface GraphSummaryDto {
  id: string;
  name: string;
  description?: string;
  /** The newest version of its history (`v3`); `none` when it has none, `unknown` when it could not be read. */
  currentVersion: string;
  parentGraphId?: string;
  branchPointVersion?: string;
  /** The graph it was branched from is deleted: no diff or merge with it until it is restored. */
  parentDeleted?: true;
  /** `archived` or `deleted`; left out for an active graph. */
  status?: string;
  deletedAt?: string;
  createdAt: string;
  updatedAt: string;
  eventCount?: number;
  arcCount?: number;
  relationshipCount?: number;
  /** The world's own calendars, when the graph has them (see `@althistory/calendar`). */
  calendar?: WorldCalendarSet;
}

/** What to do with the dates of a graph given another calendar (docs/specs/world-calendars.md, Req 19). */
export interface CalendarChangeOptions {
  /** Say which dates would read differently, and change nothing. */
  dryRun?: boolean;
  /** Keep the dates as written, moving the events, rather than the moments. */
  keepDates?: 'moments' | 'written';
  /** That dates may read differently; without it such a change is refused. */
  confirmDateChanges?: boolean;
}

/** A graph given a calendar; or, of a dry run, the graph as it is and what the calendar would do. */
export type CalendarChangeDto = GraphSummaryDto & { dryRun?: true; calendarChange?: CalendarChangeReport };

export interface VersionDto {
  /** As `graph rollback` takes it: "v3". */
  version: string;
  timestamp: string;
  operation: string;
  description?: string;
  /** A name the author gave the version. */
  label?: string;
}

/** An extraction waiting in the app for someone to approve it. */
export interface IngestionJobDto {
  jobId: string;
  status: string;
  source: string;
  createdAt: string;
  events: number;
  arcs: number;
  relationships: number;
}

/** What a staged extraction holds, by the ids `ingest approve --events` takes. */
export interface IngestionReviewDto {
  jobId: string;
  status: string;
  /** `selected` is false for a row staged for the reviewer to tick: an approval without ids leaves it out. */
  events: (EventDto & { selected: boolean })[];
  arcs: (ArcDto & { selected: boolean })[];
  relationships: CausalRelationshipDto[];
  validationIssues: { entityId: string; severity: string; message: string }[];
}

export interface ApproveIngestionOptions {
  /** The graph to write into; or give `graphName` for a new one. */
  graphId?: string;
  graphName?: string;
  /** Only these events (and the links between them); default: everything staged. */
  eventIds?: string[];
  /** Approve a review whose earlier import a restart cut off, and which may be in the graph already. */
  confirmReimport?: boolean;
}

export interface EventDto {
  id: string;
  graphId: string;
  description: string;
  timestamp: string;
  actor?: string;
  target?: string;
  importance?: number;
  metadata?: Record<string, unknown>;
  createdAt?: string;
  updatedAt?: string;
  /** What an edit has to say: its stored record was damaged, and what may be lost with it. */
  warnings?: string[];
}

export interface ArcDto {
  id: string;
  graphId: string;
  name: string;
  description?: string;
  startTime: string;
  endTime: string;
  parentArcId?: string;
  level?: number;
  eventIds?: string[];
  /** As an event's. */
  warnings?: string[];
}

export interface CausalRelationshipDto {
  id: string;
  graphId: string;
  causeId: string;
  effectId: string;
  weight?: number;
  type?: string;
  reasoning?: string;
  confidence?: number;
  isCrossGraph?: boolean;
  causeGraphId?: string;
  effectGraphId?: string;
}

export interface ValidationIssueDto {
  type: 'temporal' | 'containment' | 'causal_direction' | 'causal_cycle' | 'orphan_reference' | 'cross_graph_reference';
  severity: 'error' | 'warning';
  message: string;
  entityId?: string;
  entityType?: 'event' | 'arc' | 'relationship';
  details?: Record<string, unknown>;
}

export interface ValidationReportDto {
  valid: boolean;
  graphId: string;
  errorCount: number;
  warningCount: number;
  issues: ValidationIssueDto[];
  repaired?: boolean;
  repairsApplied?: string[];
  /**
   * The repairs that were not made, and why.
   *
   * A repair that fails is reported rather than hidden. A reference that
   * points into another graph, a cross-graph lookup that failed and a store
   * that refused a delete are reported here too: they are not repairs, so
   * they are not counted as one.
   *
   * The issue a failed repair meant to clear may or may not still be in
   * `issues`: a repair that removed the link and then failed to put the
   * reversed one in its place has cleared the issue by removing the link
   * altogether, and the report says that.
   */
  repairFailures?: string[];
}

/** The formats an export can be rendered in. */
export type ExportFormat = 'json' | 'markdown' | 'readable' | 'html' | 'dot' | 'graphml';

export interface ExportResultDto {
  graphId: string;
  format: ExportFormat;
  content?: string;
  outputPath?: string;
  bytesWritten?: number;
  /**
   * How many records the export changed or left out so that it can be imported
   * (`metadata.adjustments` of the JSON format has them in full); absent when none.
   */
  adjustments?: ExportAdjustments['counts'];
}

export interface ImportResultDto {
  graphId: string;
  imported: {
    events: number;
    arcs: number;
    relationships: number;
    pressures: number;
  };
  skipped: {
    events: number;
    arcs: number;
    relationships: number;
    pressures: number;
  };
  /**
   * Entities whose id the target graph already held. In direct mode every one
   * is counted, whatever the strategy. In remote mode the daemon reports only
   * what it skipped, so this is exact under `skip` and 0 under `overwrite` and
   * `rename`, whose collisions the daemon does not count.
   */
  conflicts: number;
  strategy: 'skip' | 'overwrite' | 'rename';
  /** What the import did that the caller may not expect (a document's calendars the graph does not keep). */
  warnings?: string[];
}

export interface IngestTextOptions {
  mode?: 'pattern' | 'llm' | 'hybrid';
  provider?: 'openai' | 'anthropic';
  model?: string;
  temperature?: number;
  groupArcs?: boolean;
  inferCauses?: boolean;
  /** Without the app, group and infer when the two above are left out (the app does neither). */
  enrichByDefault?: boolean;
  minConfidence?: number;
  /** Without the app: write rows whose year had no BC or AD, which are otherwise left out (no review asks). */
  includeAssumedEra?: boolean;
  dryRun?: boolean;
  graphName?: string;
}

export interface IngestUrlOptions {
  followLinks?: boolean;
  depth?: number;
  maxPages?: number;
  filter?: string;
  provider?: 'openai' | 'anthropic';
  model?: string;
  temperature?: number;
  groupArcs?: boolean;
  inferCauses?: boolean;
  minConfidence?: number;
  /** Without the app: write rows whose year had no BC or AD, which are otherwise left out (no review asks). */
  includeAssumedEra?: boolean;
  dryRun?: boolean;
  graphName?: string;
}

export interface IngestWikidataOptions {
  preset?: string;
  sparql?: string;
  limit?: number;
  groupArcs?: boolean;
  inferCauses?: boolean;
  minConfidence?: number;
  dryRun?: boolean;
  graphName?: string;
}

/**
 * A causal relationship that could not be created.
 */
export interface SkippedRelationship {
  causeEventId: string;
  effectEventId: string;
  /** Why it was skipped. */
  reason: string;
}

export interface IngestResultDto {
  graphId: string;
  eventsCreated: number;
  arcsCreated: number;
  relationshipsCreated: number;
  dryRun: boolean;
  /** Rows a direct ingest did not write, and why. */
  leftOut?: { eraAssumed: number; note: string };
  /**
   * Set when the extraction was returned for review and nothing was written.
   *
   * The daemon's ingestion routes return a review job that holds the
   * extracted entities until a reviewer approves it, so a remote ingestion
   * creates nothing. The job is named here, so the caller knows where the
   * entities are waiting.
   */
  pendingReview?: {
    jobId: string;
    events: number;
    arcs: number;
    relationships: number;
    /** The command that writes it. */
    approve?: string;
  };
  entities: {
    events: EventDto[];
    arcs: ArcDto[];
    relationships: CausalRelationshipDto[];
  };
  /**
   * The relationships that were not created.
   *
   * They are reported rather than dropped: a link that the server refused
   * is a fact about the ingest, not a detail to hide.
   */
  skippedRelationships?: SkippedRelationship[];
  /**
   * Wikidata rows that became no event, counted by reason (no date, an
   * unreadable one, one beyond the timeline's range, one outside the range
   * asked for). Absent when every row was kept.
   */
  droppedRows?: DroppedRows;
  /** Sentences that became no event, and why. Absent when every sentence was read. */
  unread?: UnreadText;
  /**
   * Why the language model's answer was not used, or not all of it (a refused
   * request, an answer cut off at the token limit): the extraction kept the
   * pattern reading, or the model's events without its links. Absent when the
   * model answered or none was configured.
   */
  llmError?: string;
}

/**
 * What `generate timeline` writes. There are two kinds, and a request is one
 * or the other:
 *
 * - an alternate history: a `premise` and the `divergencePoint` where real
 *   history turns;
 * - an invented world: a `world` to chronicle from its beginning, with no real
 *   history under it, and optionally the `calendar` its years are counted in.
 */
export interface GenerateTimelineOptions {
  premise?: string;
  divergencePoint?: string;
  /** An invented world to chronicle, instead of a premise and a point of divergence. */
  world?: string;
  /**
   * The invented world's calendar. `epochYear` defaults to the start date's
   * year, or 1000 when there is no start date.
   */
  calendar?: { epochYear?: number; eraLabel?: string; name?: string; monthNames?: string[] } | WorldCalendarSet;
  startDate?: string;
  endDate?: string;
  eventCount?: number;
  depth?: number;
  style?: 'academic' | 'narrative' | 'concise';
  provider?: 'openai' | 'anthropic';
  model?: string;
  temperature?: number;
  graphName?: string;
  dryRun?: boolean;
}

export interface GenerateBranchOptions {
  sourceGraphId: string;
  divergeAtEventId: string;
  counterfactualPrompt: string;
  branchName: string;
  eventCount?: number;
  provider?: 'openai' | 'anthropic';
  model?: string;
  dryRun?: boolean;
  /** Keep the source's events after the point of divergence in the branch (default: they are left out). */
  keepLaterEvents?: boolean;
}

export interface GenerateExpandOptions {
  graphId: string;
  arcId?: string;
  timeWindow?: string;
  eventCount?: number;
  provider?: 'openai' | 'anthropic';
  model?: string;
  dryRun?: boolean;
}

export interface GenerateSimulateOptions {
  graphId: string;
  steps?: number;
  /** Months of the graph's own calendar each hop advances (a world's, when it has one); default: one year of that calendar. */
  timeAdvanceMonths?: number;
  dryRun?: boolean;
  /** Point of divergence; defaults to the latest event in the graph. */
  anchorEventId?: string;
  /** Domain to evolve; defaults to the dominant inferred pressure. */
  domain?: SimulationDomain;
  /** 0..1 - biases causal weights and event importance. */
  aggressiveness?: number;
  /** Optional premise recorded on every generated event. */
  seedContext?: string;
}

export interface GenerationResultDto {
  graphId: string;
  graphName: string;
  premise: string;
  divergencePoint: string;
  /** The invented world, when the timeline chronicles one. */
  world?: string;
  /** The calendar the generated graph counts its years in. */
  calendar?: WorldCalendarSet;
  /**
   * Who wrote the events: `model`, or `template` when there was no model key
   * or the model's answer could not be used. A template is a skeleton to
   * rewrite. Absent for a simulation, which is a pressure model, not prose.
   */
  source?: 'model' | 'template';
  /**
   * Why a configured model's answer was not used, when `source` is
   * `template` although a model was asked: the request failed (a retired
   * model, a refused key, a rate limit past the retries), the answer was cut
   * off at the token limit, or it held too few usable events.
   */
  modelError?: string;
  eventCount: number;
  arcCount: number;
  relationshipCount: number;
  events: EventDto[];
  arcs: ArcDto[];
  relationships: CausalRelationshipDto[];
  validation: ValidationReportDto;
  /** A branch: how many of the source's events after the divergence were left out of it. */
  droppedLaterEvents?: number;
}
