/**
 * Import Service for importing Althistory export files
 *
 * Provides:
 * - Format validation (structure, required fields, types)
 * - File size validation (security)
 * - Input sanitization (XSS prevention)
 * - Temporal constraint checking (events within arcs, valid dates)
 * - Causal consistency checking (cause before effect)
 * - Referential integrity checking (no orphan references)
 * - Conflict detection (duplicate IDs, temporal violations, causal paradoxes)
 * - Import preview (diff calculation)
 * - Atomic import execution with rollback
 * - Async job support for large imports
 * - Provenance recording for imported entities
 */

import { hasLinkEvidence, importedEvidence, NO_EVIDENCE_PLACEHOLDER } from '@/utils/linkEvidence';
import { GraphRepository } from '../repositories/GraphRepository';
import {
  type WorldCalendarSet,
  adoptableCalendarSet,
  parseWorldText,
  sameCalendarSet,
  storedCalendarSet,
  toInstant,
  compareInstants,
  unreadDateReason,
} from '@althistory/calendar';
import { importedMetadata, readImportedTime } from '@/utils/importedTime';
import { IMPORT_STAMPS, withoutImportStamps } from '@/utils/importStamps';
import { DataCorruptionError, NotFoundError } from '@/utils/errors';
import { READABLE_EXPORT_VERSIONS } from '@/utils/exportVersion';
import { JobRepository } from '../repositories/JobRepository';
import { CommitControl, ResolvedGraphData, EntityChanges } from '../repositories/VersionRepository';
import type { AsyncJob } from '../models/AsyncJob';
import { detachedFromRequest, rethrowPassThrough } from '../utils/requestBudget';
import { adjustmentWarnings } from './exportable';
import { isScore } from './entityRules';
import {
  AlthistoryExport,
  ExportData,
  ExportMetadata,
  ExportedEvent,
  ExportedArc,
  ExportedRelationship,
  ExportedPressure,
  CrossGraphRef,
  withCurrentPressures,
} from './ExportService';
import { isPressureType } from './keptPressures';
import { currentDescription } from './pressureDetection';
import { createLogger, ILogger } from '../utils/logger';
import * as crypto from 'crypto';
import { isTemporalInversion } from '@/utils/causalOrder';
import type { EntityType, UnreadableRecord, VersionRef } from '../models/Graph';
import { arcSpanProblem, isArcLevel } from '../models/Arc';
import type { HeadReplacedHook } from './LiveStoreSyncService';
import { deferLiveStoreSaves } from '../utils/LocalGraphStore';
import { type ImportWarningGroup, withWarningGroups } from './importWarnings';
import { calendarMark, withGraphWrite } from '../utils/graphWriteLock';
import {
  type ImportGraphState,
  type ImportPlan,
  type SettledConflict,
  type StoredRecord,
  emptyGraphState,
  judgeImportPlan,
  parentOf,
  planImport,
  planWarnings,
} from './importPlan';
import { momentText } from './ArcHierarchyService';
import { shortName } from '@/utils/shortName';

// ============================================================================
// Constants
// ============================================================================

/**
 * Maximum file size for imports (10MB)
 * FIX #14: This MUST match MAX_IMPORT_FILE_SIZE in frontend/src/components/import/ImportUploadStep.tsx
 * and validateContentLength() in api/routes/import.ts
 */
export const MAX_IMPORT_SIZE_BYTES = 10 * 1024 * 1024;

/** FIX A#9: Default threshold for async import (100 entities) */
export const DEFAULT_ASYNC_IMPORT_THRESHOLD = 100;

/** FIX B#4: Default stale job threshold (30 minutes) */
export const DEFAULT_STALE_JOB_THRESHOLD_MS = 30 * 60 * 1000;

/** The lists of a document's `data`, and what an entry of each is called. */
const SECTION_ENTRIES = [
  ['events', 'Event'],
  ['arcs', 'Arc'],
  ['causalRelationships', 'Relationship'],
  ['inferredPressures', 'Pressure'],
  ['crossGraphRefs', 'Cross-graph reference'],
] as const;

/** Maximum string length for sanitization */
const MAX_STRING_LENGTH = 10000;

// ============================================================================
// Import Types
// ============================================================================

export interface ImportError {
  path: string;
  message: string;
  code: ImportErrorCode;
  /**
   * Set on a refusal of the graph a merge ends with that some combination of
   * choices on its conflicts clears (see `ChoiceSearch` in `importPlan.ts`).
   * Exact within the search's bounds -- at most 729 combinations (and 9
   * arcs varied) for one refusal, and a budget of 100,000 entities judged for
   * the whole check -- and set without trying past them. The wizard checks
   * before the choices are made, and shows only these as warnings.
   */
  settleable?: boolean;
}

export type ImportErrorCode =
  | 'INVALID_FORMAT'
  | 'MISSING_FIELD'
  | 'INVALID_TYPE'
  | 'INVALID_VALUE'
  | 'TEMPORAL_VIOLATION'
  | 'CAUSAL_PARADOX'
  | 'ORPHAN_REFERENCE'
  | 'DUPLICATE_ID'
  | 'VERSION_MISMATCH'
  | 'FILE_TOO_LARGE'
  | 'CHECKSUM_MISMATCH'
  | 'SECURITY_VIOLATION'
  | 'ARC_HIERARCHY_VIOLATION';

export interface ImportWarning {
  path: string;
  message: string;
  code: ImportWarningCode;
}

export type ImportWarningCode =
  | 'FUTURE_DATE'
  | 'MISSING_PROVENANCE'
  | 'LOW_CONFIDENCE'
  | 'MISSING_EVIDENCE'
  | 'RENAMED_ID'
  | 'DEPRECATED_FIELD'
  | 'EMPTY_COLLECTION'
  | 'INVALID_VALUE'
  | 'CALENDAR_MISMATCH'
  | 'MISSING_CHECKSUM'
  | 'LINK_LEFT_OUT'
  | 'PRESSURE_LEFT_OUT'
  | 'ARC_LEFT_OUT'
  | 'EXPORT_ADJUSTED'
  /** The export could not read these records, so the file does not have them. */
  | 'EXPORT_UNREADABLE'
  | 'REFERENCE_NOT_FOUND'
  | 'ALREADY_IN_GRAPH'
  | 'LIVE_STORE_NOT_REBUILT';

export interface ImportSummary {
  eventCount: number;
  arcCount: number;
  relationshipCount: number;
  pressureCount: number;
  crossRefCount: number;
  temporalRange?: { start: string; end: string };
  actors: string[];
}

export interface ImportValidationResult {
  valid: boolean;
  errors: ImportError[];
  warnings: ImportWarning[];
  summary: ImportSummary;
}

export interface ImportConflict {
  id: string;
  type: ImportConflictType;
  severity: 'error' | 'warning';
  entityType: 'event' | 'arc' | 'relationship' | 'pressure';
  entityId: string;
  existingEntity?: Record<string, unknown>;
  incomingEntity: Record<string, unknown>;
  suggestedResolution: ConflictResolution;
  message: string;
  /** The graph holds the same record: a `warning`, which needs no choice (it is kept unless one is made). */
  identical?: true;
}

export type ImportConflictType = 'duplicate-id' | 'temporal-violation' | 'orphan-reference' | 'arc-boundary-violation';

export type ConflictResolution = 'skip' | 'overwrite' | 'rename';

export interface EntityCounts {
  events: number;
  arcs: number;
  relationships: number;
  pressures: number;
}

export interface ImportPreview {
  toCreate: EntityCounts;
  toUpdate: EntityCounts;
  /** What the graph already holds and keeps as it is. */
  toSkip: EntityCounts;
  toDelete: EntityCounts;
  conflicts: ImportConflict[];
  /** Why the import would be refused; empty when it would go in. */
  errors: ImportError[];
  warnings: ImportWarning[];
}

export type ImportMode = 'merge' | 'replace' | 'create-new';

export interface ImportOptions {
  graphId?: string;
  mode: ImportMode;
  conflictResolution: ConflictResolution | 'manual';
  manualResolutions?: Record<string, ConflictResolution>;
  /** User performing the import (for provenance) */
  userId?: string;
}

/** What a plan does with each record of its document, counted: the preview's numbers and the result's. */
function plannedCounts(plan: ImportPlan): Record<'created' | 'updated' | 'skipped', EntityCounts> {
  const none = (): EntityCounts => ({ events: 0, arcs: 0, relationships: 0, pressures: 0 });
  const counts = { created: none(), updated: none(), skipped: none() };
  const planned = {
    events: plan.events,
    arcs: plan.arcs,
    relationships: plan.links,
    pressures: plan.pressures,
  } as const;
  for (const kind of ['events', 'arcs', 'relationships', 'pressures'] as const) {
    for (const { action } of planned[kind]) {
      counts[action === 'skip' ? 'skipped' : action === 'overwrite' ? 'updated' : 'created'][kind]++;
    }
  }
  return counts;
}

/** Pass on that a graph's version is damaged, where another failure to read it means it holds nothing yet. */
function rethrowDamage(error: unknown): void {
  if (error instanceof DataCorruptionError) throw error;
}

/** A required text field as the models take it: a string with something besides whitespace. */
function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Whether `requestedBy` may see a job recorded for `owner`. A caller that names
 * no requester (in-process callers, tests with auth disabled) sees every job; a
 * named requester sees only its own jobs and jobs that recorded no owner.
 */
function isRequester(owner: string | undefined, requestedBy: string | undefined): boolean {
  return requestedBy === undefined || owner === undefined || owner === requestedBy;
}

export interface ImportResult {
  success: boolean;
  graphId: string;
  graphVersion: number;
  /** Everything it wrote: `created` and `updated` together. */
  imported: EntityCounts;
  /** Of `imported`: what the graph did not hold. */
  created: EntityCounts;
  /** Of `imported`: what replaced a record the graph held. */
  updated: EntityCounts;
  skipped: EntityCounts;
  deleted: EntityCounts;
  errors: ImportError[];
  warnings: ImportWarning[];
  /** The warnings by kind, in an answer of the API: each with its count and the first few. */
  warningGroups?: ImportWarningGroup[];
  jobId?: string;
}

export interface ImportJob {
  id: string;
  status: 'pending' | 'processing' | 'completed' | 'failed' | 'cancelled';
  progress: number;
  progressMessage?: string;
  /** While its records are being written: how many of them are. */
  records?: { done: number; total: number };
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  result?: ImportResult;
  error?: string;
  /**
   * Whether a cancel would still stop it. False once it is recording its
   * result (it then ends as it would have), once a cancel was asked for, and
   * once it has ended.
   */
  cancellable: boolean;
  /** A cancel was asked for, and the import has not stopped yet. */
  cancelling?: boolean;
}

/** What became of a request to cancel an import. */
export type ImportCancelRequest =
  /** It stops before it records anything, and what it made is removed. */
  | 'cancelling'
  /** It is recording its result, or its end: it ends as it would have. */
  | 'too-late'
  /** No import with that id is running here (or none the caller may see). */
  | 'not-running';

/** An import this process is running as a job. */
interface ActiveImport {
  cancel: boolean;
  /** Aborted with `cancel`, so an import still waiting for its graph leaves the queue at once. */
  stopped: AbortController;
  /** The target's `calendarMark` when the import was asked for. */
  datesReadAt?: number;
  /** Set when the service itself stopped it (a timeout, a shutdown): the job ends failed, saying so. */
  stoppedBecause?: string;
  /** Past the point of no return: what it writes now counts. */
  tooLate: boolean;
  requestedBy?: string;
  /** Where it is now: the job's file is brought up to date only every few percent. */
  at?: { progress: number; message: string; records?: { done: number; total: number } };
  /** Settles when the job's end has been recorded. */
  done: Promise<void>;
}

/** Thrown into an import that was asked to stop, where it can still leave everything as it was. */
class ImportStoppedError extends Error {
  constructor() {
    super('Import cancelled');
    this.name = 'ImportStoppedError';
  }
}

/**
 * What an import job records just before its point of no return, so that a
 * start after a crash can tell whether it landed (see `importRecovery.ts`).
 */
export interface PlannedImportEnd {
  graphId: string;
  /** The version a merge or replace is about to record; absent for a new graph, which counts once it is `active`. */
  version?: number;
  treeHash?: string;
  /** What the job answers if it landed. */
  result: ImportResult;
}

/** What an import job carries in `parameters.metadata`. */
export interface ImportJobMetadata {
  mode: ImportMode;
  graphId?: string;
  requestedBy?: string;
  /** The graph a create-new import made, hidden until the import completes. */
  newGraphId?: string;
  planned?: PlannedImportEnd;
}

export function importJobMetadata(job: Pick<AsyncJob, 'parameters'>): Partial<ImportJobMetadata> {
  return (job.parameters as unknown as { metadata?: Partial<ImportJobMetadata> }).metadata ?? {};
}

/** How far the progress must move before it is written again, in percent. */
const PROGRESS_STEP = 5;
/** How long `destroy` waits for the imports it stopped to undo themselves. */
const SHUTDOWN_WAIT_MS = 5000;

export interface ImportServiceConfig {
  dataDir: string;
  /**
   * Called after an import commits to a graph's version tree, so its live
   * store can be brought up to the new head (see `LiveStoreSyncService`).
   */
  onHeadReplaced?: HeadReplacedHook;
  /** Remove every live entity of a graph: a new graph whose import stopped or failed. */
  clearLiveStore?: (graphId: string) => Promise<void>;
  /** Called once a graph an import made is complete and can be opened, to announce it. */
  onGraphCreated?: (graph: { id: string; name: string }) => void;
  /** FIX A#9: Configurable threshold for async import (default: 100 entities) */
  asyncImportThreshold?: number;
  /** FIX B#4: Configurable stale job threshold in ms (default: 30 minutes) */
  staleJobThresholdMs?: number;
}

/**
 * An entity read back from the version store: opaque fields, plus the id that the
 * import pipeline matches and reports on.
 */
type StoredEntity = Record<string, unknown> & { id: string };

/**
 * A graph's current contents as entity lists. The version store keeps entities in
 * id-keyed maps (see ResolvedGraphData); conflict detection, preview and
 * replace-mode deletes all work in terms of lists.
 */
type ExistingGraphData = {
  [K in keyof ResolvedGraphData]: StoredEntity[];
};

/** An import worked out before anything is written: refused, or the plan to write (see `resolveImport`). */
type ResolvedImport =
  | {
      ok: false;
      errors: ImportError[];
      warnings: ImportWarning[];
      summary: ImportSummary;
      conflicts: ImportConflict[];
      /** The plan that was refused, when the document could be planned. */
      plan?: ImportPlan;
    }
  | {
      ok: true;
      plan: ImportPlan;
      document: AlthistoryExport;
      warnings: ImportWarning[];
      summary: ImportSummary;
      conflicts: ImportConflict[];
    };

/** The fields of each kind of record that a document carries. */
const RECORD_FIELDS: Record<ImportConflict['entityType'], readonly string[]> = {
  event: ['description', 'actor', 'target', 'timestamp', 'sourceRef', 'metadata'],
  arc: ['name', 'description', 'start_time', 'end_time', 'level', 'parent_arc_id', 'sourceRef', 'metadata'],
  relationship: [
    'cause_event_id',
    'effect_event_id',
    'weight',
    'evidence',
    'confidence',
    'relationship_type',
    'sourceRef',
    'causeGraphId',
    'effectGraphId',
  ],
  pressure: ['description', 'confidence_score', 'pressure_type', 'evidence_event_ids', 'affected_arc_ids'],
};
const TIME_FIELDS: ReadonlySet<string> = new Set(['timestamp', 'start_time', 'end_time']);

/**
 * Whether the graph's record says what the document's does. What only the
 * storing of it added is left aside: an import's stamps, and the references
 * the document lists apart. An arc's parent is the one it names, in its field
 * or (an arc made in the app) in its metadata alone.
 */
function sameRecord(kind: ImportConflict['entityType'], held: object, given: object): boolean {
  const comparable = (record: object): string =>
    JSON.stringify(
      RECORD_FIELDS[kind].map((field) => {
        if (field === 'parent_arc_id') return parentOf(record as Record<string, unknown>);
        const value = (record as Record<string, unknown>)[field];
        if (value === undefined || value === null || value === '') return null;
        if (TIME_FIELDS.has(field)) {
          const time = toInstant(value);
          return isNaN(time.getTime()) ? value : time.toISOString();
        }
        if (field !== 'metadata') return value;
        const {
          crossGraphRefs: _refs,
          parentArcId: _parent,
          ...own
        } = (withoutImportStamps(value) ?? {}) as Record<string, unknown>;
        // None at all and an empty one say the same.
        return Object.keys(own).length > 0 ? sorted(own) : null;
      })
    );
  return comparable(held) === comparable(given);
}

/** A value with the keys of its objects in order, and those with no value left out. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, entry]) => entry !== undefined && entry !== null)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, entry]) => [key, sorted(entry)])
  );
}

/** How a repeated id is reported: something to settle, or the same record again. */
function sameOrNot(message: string, identical: boolean): Pick<ImportConflict, 'severity' | 'message' | 'identical'> {
  return identical
    ? { severity: 'warning', message: `${message}, unchanged`, identical: true }
    : { severity: 'error', message };
}

/** One line for a refused import: its first reason, and how many more there are. */
function refusalSummary(errors: readonly ImportError[]): string {
  const [first] = errors;
  if (!first) return 'Import failed';
  const more = errors.length > 1 ? ` (and ${errors.length - 1} more)` : '';
  return `Import refused: ${first.path}: ${first.message}${more}`;
}

/**
 * A read and checked document planned against the graph it goes into (see
 * `planDocument`): refused, or the plan both importers write.
 */
export type PlannedDocument =
  | { ok: false; errors: ImportError[]; conflicts: ImportConflict[]; plan?: ImportPlan }
  | { ok: true; plan: ImportPlan; graph: ImportGraphState; conflicts: ImportConflict[] };

// ============================================================================
// ImportService Implementation
// ============================================================================

export class ImportService {
  private readonly graphRepository: GraphRepository;
  private readonly jobRepository: JobRepository;
  private readonly logger: ILogger;
  private readonly activeImports: Map<string, ActiveImport> = new Map();
  private cleanupInterval: ReturnType<typeof setInterval> | null = null;
  private isDestroyed = false;
  /** FIX A#9: Configurable threshold for async import */
  private readonly asyncImportThreshold: number;
  /** Brings a graph's live store up to its version head after an import. */
  private readonly onHeadReplaced?: HeadReplacedHook;
  private readonly clearLiveStore?: ImportServiceConfig['clearLiveStore'];
  private readonly onGraphCreated?: ImportServiceConfig['onGraphCreated'];
  /** FIX B#4: Configurable stale job threshold */
  private readonly staleJobThresholdMs: number;

  constructor(config: ImportServiceConfig) {
    this.graphRepository = new GraphRepository({ dataDir: config.dataDir });
    this.onHeadReplaced = config.onHeadReplaced;
    this.clearLiveStore = config.clearLiveStore;
    this.onGraphCreated = config.onGraphCreated;
    this.jobRepository = new JobRepository({ dataDir: config.dataDir });
    this.logger = createLogger('ImportService');
    // FIX A#9: Use configured threshold or default
    this.asyncImportThreshold = config.asyncImportThreshold ?? DEFAULT_ASYNC_IMPORT_THRESHOLD;
    // FIX B#4: Use configured stale threshold or default
    this.staleJobThresholdMs = config.staleJobThresholdMs ?? DEFAULT_STALE_JOB_THRESHOLD_MS;
  }

  /** Whether a copy is still filling the graph: nothing is imported into it, nor validated against it, until it completes (#47). */
  async isBeingCopied(graphId: string): Promise<boolean> {
    return (await this.graphRepository.findById(graphId).catch(() => null))?.status === 'copying';
  }

  /**
   * Initialize the service
   */
  async initialize(): Promise<void> {
    await this.graphRepository.initialize();
    await this.jobRepository.initialize();

    // FIX B#24: Start cleanup interval for stale jobs (runs every 5 minutes)
    this.cleanupInterval = setInterval(() => this.cleanupStaleJobs(), 5 * 60 * 1000);
  }

  /**
   * FIX B#24: Destroy the service and stop cleanup interval
   *
   * Imports still running are asked to stop, and end failed with nothing
   * written; one past its point of no return finishes. Waits a while for them;
   * one that takes longer is settled by the next start (`importRecovery.ts`).
   */
  async destroy(): Promise<void> {
    this.isDestroyed = true;
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
    const ending: Promise<void>[] = [];
    for (const state of this.activeImports.values()) {
      this.stop(state, 'The server stopped during the import, so nothing was imported. Import the file again.');
      ending.push(state.done);
    }
    if (ending.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SHUTDOWN_WAIT_MS);
      });
      await Promise.race([Promise.all(ending), timeout]);
      clearTimeout(timer);
    }
    this.jobRepository.stop();
  }

  /** Ask a running import to stop, unless what it writes already counts or a cancel was asked for. */
  private stop(state: ActiveImport, because: string): void {
    if (state.tooLate || state.cancel) return;
    state.cancel = true;
    state.stoppedBecause = because;
    state.stopped.abort(new ImportStoppedError());
  }

  /**
   * Stop jobs that have been processing for too long
   * FIX B#4: Uses configurable stale job threshold
   *
   * Only asked to stop: the import itself records its end once it has undone
   * what it made, so a job never reads failed while it is still writing.
   */
  private async cleanupStaleJobs(): Promise<void> {
    const now = Date.now();
    const thresholdMinutes = Math.round(this.staleJobThresholdMs / 60000);

    for (const [jobId, state] of this.activeImports) {
      const job = await this.jobRepository.findById(jobId);
      if (!job?.startedAt || now - new Date(job.startedAt).getTime() <= this.staleJobThresholdMs) continue;
      this.logger.warn('Stopping an import that has run too long', { jobId, startedAt: job.startedAt });
      this.stop(state, `The import was stopped after ${thresholdMinutes} minutes. Nothing was imported.`);
    }
  }

  // ==========================================================================
  // Security & Sanitization
  // ==========================================================================

  /**
   * Validate import data size (security check)
   */
  validateSize(data: unknown): ImportError | null {
    const jsonString = JSON.stringify(data);
    if (jsonString.length > MAX_IMPORT_SIZE_BYTES) {
      return {
        path: '$',
        message: `Import data exceeds maximum size of ${MAX_IMPORT_SIZE_BYTES / 1024 / 1024}MB`,
        code: 'FILE_TOO_LARGE',
      };
    }
    return null;
  }

  /**
   * FIX #5 + FIX #7: Validate and sanitize string input for security
   *
   * Defense in depth approach:
   * - Truncate overly long strings
   * - Detect and sanitize dangerous HTML/script patterns
   * - Log warnings for suspicious content
   *
   * FIX #7: Now sanitizes dangerous patterns rather than just warning
   */
  private validateString(input: string, path: string): { value: string; warning?: string } {
    if (typeof input !== 'string') return { value: input };

    // Truncate overly long strings (this is still a security measure)
    let sanitized = input.slice(0, MAX_STRING_LENGTH);
    const wasTruncated = sanitized.length < input.length;

    // FIX #7: Dangerous patterns to sanitize (not just warn)
    const dangerousPatterns: Array<{ pattern: RegExp; replacement: string; name: string }> = [
      // Script tags - completely remove
      {
        pattern: /<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi,
        replacement: '[script removed]',
        name: 'script tag',
      },
      // javascript: URLs - escape the colon
      { pattern: /javascript:/gi, replacement: 'javascript&#58;', name: 'javascript URL' },
      // Event handlers - escape the equals sign
      { pattern: /\bon(\w+)\s*=/gi, replacement: 'on$1&#61;', name: 'event handler' },
      // data: URLs with HTML content
      { pattern: /data:\s*text\/html/gi, replacement: 'data:text/plain', name: 'data URL' },
      // SVG with embedded scripts
      { pattern: /<svg[^>]*>.*?<script/gi, replacement: '<svg>[sanitized]', name: 'SVG script' },
    ];

    const warnings: string[] = [];

    for (const { pattern, replacement, name } of dangerousPatterns) {
      if (pattern.test(sanitized)) {
        this.logger.warn('Dangerous content sanitized in import', { path, type: name });
        warnings.push(`${name} sanitized at ${path}`);
        // Reset lastIndex for global regex before using replace
        pattern.lastIndex = 0;
        sanitized = sanitized.replace(pattern, replacement);
      }
    }

    let warning: string | undefined;
    if (wasTruncated) {
      warning = `Content truncated at ${path} (exceeded ${MAX_STRING_LENGTH} chars)`;
    } else if (warnings.length > 0) {
      warning = warnings.join('; ');
    }

    return { value: sanitized, warning };
  }

  /**
   * Validate all string fields in an object (including arrays)
   * FIX #5: Validate instead of escape - preserves original data
   */
  /**
   * Copy an object, validating/sanitizing every string it contains.
   *
   * `T` is deliberately unconstrained. The previous `T extends Record<string, unknown>`
   * constraint was unusable: a domain interface such as ExportedEvent has no implicit
   * index signature, so every real call site failed to type-check, and inference then
   * fell back to Record<string, unknown>, which erased the entity's own fields from the
   * result. Sanitizing preserves the shape, so the type is carried through unchanged.
   */
  private validateAndCopyObject<T>(obj: T, basePath: string = '$'): T {
    const result = { ...obj } as Record<string, unknown>;
    for (const [key, value] of Object.entries(result)) {
      const path = `${basePath}.${key}`;
      if (typeof value === 'string') {
        const { value: validatedValue } = this.validateString(value, path);
        (result as Record<string, unknown>)[key] = validatedValue;
      } else if (Array.isArray(value)) {
        (result as Record<string, unknown>)[key] = value.map((item, index) => {
          if (typeof item === 'string') {
            const { value: validatedValue } = this.validateString(item, `${path}[${index}]`);
            return validatedValue;
          } else if (typeof item === 'object' && item !== null) {
            return this.validateAndCopyObject(item as Record<string, unknown>, `${path}[${index}]`);
          }
          return item;
        });
      } else if (typeof value === 'object' && value !== null) {
        (result as Record<string, unknown>)[key] = this.validateAndCopyObject(value as Record<string, unknown>, path);
      }
    }
    return result as T;
  }

  // Backward compatibility alias
  private sanitizeObject<T>(obj: T): T {
    return this.validateAndCopyObject(obj);
  }

  /**
   * Validate checksum if provided
   * FIX #3: Use timing-safe comparison to prevent timing attacks
   * FIX #9: Properly handle empty string checksum
   *
   * Accepts the structural minimum this method actually reads (the metadata's
   * `checksum` and the `data` section that gets stringified), so that
   * validateFormat can hand it already-narrowed untrusted input. Widening the
   * accepted type keeps every AlthistoryExport caller valid.
   */
  validateChecksum(data: { metadata: ExportMetadata; data: unknown }): ImportError | null {
    // FIX #9: Explicitly check for undefined/null, treat empty string as missing checksum
    // Empty string should be treated as "no checksum provided", not as a valid checksum to validate against
    if (data.metadata.checksum === undefined || data.metadata.checksum === null || data.metadata.checksum === '') {
      return null; // Checksum is optional
    }

    // Calculate checksum of data section
    const dataString = JSON.stringify(data.data);
    const calculatedChecksum = crypto.createHash('sha256').update(dataString).digest('hex');
    const providedChecksum = data.metadata.checksum;

    // FIX #3: Use timing-safe comparison to prevent timing attacks
    // Both strings must be the same length for timingSafeEqual
    const calculatedBuffer = Buffer.from(calculatedChecksum, 'hex');
    const providedBuffer = Buffer.from(providedChecksum, 'hex');

    // If lengths don't match, checksums are definitely different
    // Still use a constant-time operation to avoid leaking length info
    if (calculatedBuffer.length !== providedBuffer.length) {
      return {
        path: '$.metadata.checksum',
        message: 'Checksum validation failed - data may be corrupted',
        code: 'CHECKSUM_MISMATCH',
      };
    }

    // Use timing-safe comparison
    const isValid = crypto.timingSafeEqual(calculatedBuffer, providedBuffer);

    if (!isValid) {
      return {
        path: '$.metadata.checksum',
        message: 'Checksum validation failed - data may be corrupted',
        code: 'CHECKSUM_MISMATCH',
      };
    }
    return null;
  }

  // ==========================================================================
  // Format Validation
  // ==========================================================================

  /**
   * Validate import data format and structure
   */
  /**
   * @param calendar The calendars the document's dates are read with: those
   * of the graph it goes into. Left out, the document's own (a new graph's).
   */
  async validateFormat(data: unknown, calendar?: WorldCalendarSet | null): Promise<ImportValidationResult> {
    const errors: ImportError[] = [];
    const warnings: ImportWarning[] = [];

    // Check file size first
    const sizeError = this.validateSize(data);
    if (sizeError) {
      errors.push(sizeError);
      return this.createValidationResult(false, errors, warnings);
    }

    // Check basic structure
    if (!data || typeof data !== 'object') {
      errors.push({
        path: '$',
        message: 'Import data must be an object',
        code: 'INVALID_FORMAT',
      });
      return this.createValidationResult(false, errors, warnings);
    }

    const importData = data as Record<string, unknown>;

    // Validate version
    if (typeof importData.version !== 'string' || !READABLE_EXPORT_VERSIONS.includes(importData.version)) {
      errors.push({
        path: '$.version',
        message: `Unsupported version: ${importData.version}. Expected '1.0' or '1.1'`,
        code: 'VERSION_MISMATCH',
      });
    }

    // Validate metadata
    this.validateMetadata(importData.metadata, errors, warnings);
    warnings.push(...adjustmentWarnings(importData.metadata));

    // Validate data section
    if (!importData.data || typeof importData.data !== 'object') {
      errors.push({
        path: '$.data',
        message: 'Data section is required and must be an object',
        code: 'MISSING_FIELD',
      });
      return this.createValidationResult(false, errors, warnings);
    }

    // A section that is there but is not a list is refused here, as one
    // reason: every check below walks the sections as lists.
    const sections = importData.data as Record<string, unknown>;
    for (const section of ['events', 'arcs', 'causalRelationships', 'inferredPressures'] as const) {
      if (sections[section] !== undefined && sections[section] !== null && !Array.isArray(sections[section])) {
        errors.push({ path: `$.data.${section}`, message: `${section} must be an array`, code: 'INVALID_TYPE' });
      }
    }
    // So is an entry that is no record, or whose id no store can hold.
    for (const [section, what] of SECTION_ENTRIES) {
      const list = sections[section];
      if (section === 'crossGraphRefs' && list !== undefined && list !== null && !Array.isArray(list)) {
        errors.push({ path: `$.data.${section}`, message: `${section} must be an array`, code: 'INVALID_TYPE' });
      }
      if (!Array.isArray(list)) continue;
      list.forEach((entry: unknown, index) => {
        const path = `$.data.${section}[${index}]`;
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          errors.push({ path, message: `${what} must be an object`, code: 'INVALID_TYPE' });
        } else if ((entry as { id?: unknown }).id === '__proto__') {
          errors.push({ path: `${path}.id`, message: `${what} id cannot be '__proto__'`, code: 'INVALID_VALUE' });
        }
      });
    }
    if (errors.some((error) => error.path.startsWith('$.data.'))) {
      return this.createValidationResult(false, errors, warnings);
    }

    const checkedData = importData.data as ExportData;
    const exportData = splitDuplicateLinkIds(checkedData).data;

    // Validate checksum if provided
    const metadata = importData.metadata;
    if (metadata && typeof metadata === 'object' && 'checksum' in metadata && metadata.checksum) {
      // `metadata` is verified above to be an object carrying a checksum, which is
      // all validateChecksum requires; the remaining ExportMetadata fields are
      // reported separately by validateMetadata.
      const checksumError = this.validateChecksum({
        metadata: metadata as ExportMetadata,
        data: checkedData,
      });
      if (checksumError) {
        errors.push(checksumError);
      }
    } else {
      // Nothing to verify the data against: imported as it reads, and said so,
      // so a document edited or truncated on its way here is not taken as checked.
      warnings.push({
        path: '$.metadata.checksum',
        message: 'The document carries no checksum, so its data could not be verified against the export it came from',
        code: 'MISSING_CHECKSUM',
      });
    }

    // Validate events. An invented world's timeline has no "now": its dates
    // are positions, which can lie anywhere, so none is "in the future".
    const own = readableCalendar((metadata as { calendar?: unknown } | undefined)?.calendar);
    const world = calendar !== undefined ? (calendar ?? undefined) : own;
    // Going into a graph that does not keep the document's calendars, its
    // dates keep their places on the timeline but are shown, and read, in the
    // graph's: worth saying before the import, not after.
    // So is a document without calendars going into a world: "44 BCE" is then a
    // date of that world.
    const mismatch = calendar === undefined ? null : calendarMismatch(own ?? null, calendar, exportData);
    if (mismatch) warnings.push({ path: '$.metadata.calendar', message: mismatch, code: 'CALENDAR_MISMATCH' });
    // An export made in cloud mode before links had ids of their own can hold
    // two links under one `cause->effect` id: the later ones are given fresh
    // ids on import, which is said here rather than refused as a duplicate.
    for (const renamed of splitDuplicateLinkIds(checkedData).renamed) {
      warnings.push({
        path: `$.data.causalRelationships[${renamed.index}].id`,
        message: `Relationship id '${renamed.from}' is used by more than one link (an export from before links had ids of their own); this one is imported as '${renamed.to}'`,
        code: 'RENAMED_ID',
      });
    }
    this.validateEvents(exportData.events, errors, warnings, world);

    // Validate arcs
    this.validateArcs(exportData.arcs, errors, warnings, world);

    // Validate relationships, by the instants the events' dates name (read
    // with the same calendars), so "Thaw 5" before "Thaw 4" is a paradox too.
    const readEvents = readImportedDates({ data: exportData } as AlthistoryExport, world).data.events;
    this.validateRelationships(exportData.causalRelationships, readEvents, errors, warnings);

    // Validate pressures - now treats missing references as errors
    this.validatePressures(exportData.inferredPressures, exportData.events, exportData.arcs, errors, warnings);

    // FIX B#12: Validate IDs are unique across entity types
    this.validateCrossEntityIdUniqueness(exportData, errors);

    warnings.push(...(await this.unresolvedReferenceWarnings(exportData)));

    // FIX A#6: Validate entity metadata doesn't conflict with provenance fields
    this.validateMetadataProvenanceConflicts(exportData, warnings);

    // Validate provenance (optional)
    if (importData.provenance) {
      this.validateProvenance(importData.provenance, warnings);
    } else {
      warnings.push({
        path: '$.provenance',
        message: 'No provenance information included',
        code: 'MISSING_PROVENANCE',
      });
    }

    const summary = this.calculateSummary(exportData);
    return this.createValidationResult(errors.length === 0, errors, warnings, summary);
  }

  // NOTE: `_warnings` is accepted for symmetry with the other validate* helpers
  // (validateEvents / validateRelationships do emit warnings); metadata checks
  // currently only ever produce errors.
  private validateMetadata(metadata: unknown, errors: ImportError[], _warnings: ImportWarning[]): void {
    if (!metadata || typeof metadata !== 'object') {
      errors.push({
        path: '$.metadata',
        message: 'Metadata section is required and must be an object',
        code: 'MISSING_FIELD',
      });
      return;
    }

    const meta = metadata as Record<string, unknown>;

    if (!meta.graphId || typeof meta.graphId !== 'string') {
      errors.push({
        path: '$.metadata.graphId',
        message: 'graphId is required and must be a string',
        code: 'MISSING_FIELD',
      });
    }

    if (!meta.graphName || typeof meta.graphName !== 'string') {
      errors.push({
        path: '$.metadata.graphName',
        message: 'graphName is required and must be a string',
        code: 'MISSING_FIELD',
      });
    }

    if (!meta.exportedAt || typeof meta.exportedAt !== 'string') {
      errors.push({
        path: '$.metadata.exportedAt',
        message: 'exportedAt is required and must be a string',
        code: 'MISSING_FIELD',
      });
    } else if (isNaN(Date.parse(meta.exportedAt as string))) {
      errors.push({
        path: '$.metadata.exportedAt',
        message: 'exportedAt must be a valid ISO date string',
        code: 'INVALID_VALUE',
      });
    }

    if (typeof meta.graphVersion !== 'number') {
      errors.push({
        path: '$.metadata.graphVersion',
        message: 'graphVersion is required and must be a number',
        code: 'MISSING_FIELD',
      });
    }
  }

  /**
   * FIX B#12: Validate that IDs are unique across all entity types
   * This prevents potential conflicts when entities might be referenced generically
   */
  private validateCrossEntityIdUniqueness(exportData: ExportData, errors: ImportError[]): void {
    const allIds = new Map<string, { type: string; path: string }>();

    // Collect all event IDs
    (exportData.events || []).forEach((event, index) => {
      if (event.id) {
        const existing = allIds.get(event.id);
        if (existing) {
          errors.push({
            path: `$.data.events[${index}].id`,
            message: `ID '${event.id}' is already used by ${existing.type} at ${existing.path}`,
            code: 'DUPLICATE_ID',
          });
        } else {
          allIds.set(event.id, { type: 'event', path: `$.data.events[${index}]` });
        }
      }
    });

    // Collect all arc IDs
    (exportData.arcs || []).forEach((arc, index) => {
      if (arc.id) {
        const existing = allIds.get(arc.id);
        if (existing) {
          errors.push({
            path: `$.data.arcs[${index}].id`,
            message: `ID '${arc.id}' is already used by ${existing.type} at ${existing.path}`,
            code: 'DUPLICATE_ID',
          });
        } else {
          allIds.set(arc.id, { type: 'arc', path: `$.data.arcs[${index}]` });
        }
      }
    });

    // Collect all relationship IDs
    (exportData.causalRelationships || []).forEach((rel, index) => {
      if (rel.id) {
        const existing = allIds.get(rel.id);
        if (existing) {
          errors.push({
            path: `$.data.causalRelationships[${index}].id`,
            message: `ID '${rel.id}' is already used by ${existing.type} at ${existing.path}`,
            code: 'DUPLICATE_ID',
          });
        } else {
          allIds.set(rel.id, { type: 'relationship', path: `$.data.causalRelationships[${index}]` });
        }
      }
    });

    // Collect all pressure IDs
    (exportData.inferredPressures || []).forEach((pressure, index) => {
      if (pressure.id) {
        const existing = allIds.get(pressure.id);
        if (existing) {
          errors.push({
            path: `$.data.inferredPressures[${index}].id`,
            message: `ID '${pressure.id}' is already used by ${existing.type} at ${existing.path}`,
            code: 'DUPLICATE_ID',
          });
        } else {
          allIds.set(pressure.id, { type: 'pressure', path: `$.data.inferredPressures[${index}]` });
        }
      }
    });
  }

  /**
   * FIX A#6: Check if entity metadata fields conflict with auto-added provenance fields
   * This warns users that their metadata might be overwritten during import.
   * The importer's own stamps on a record it once imported are not theirs:
   * they are written afresh, and no one loses anything (#171).
   */
  private validateMetadataProvenanceConflicts(exportData: ExportData, warnings: ImportWarning[]): void {
    const checkMetadata = (metadata: Record<string, unknown> | undefined, path: string): void => {
      if (!metadata || typeof metadata !== 'object' || metadata.imported === true) return;

      for (const field of IMPORT_STAMPS) {
        if (field in metadata) {
          warnings.push({
            path: `${path}.metadata.${field}`,
            message: `Metadata field '${field}' may be overwritten with provenance data during import`,
            code: 'DEPRECATED_FIELD',
          });
        }
      }
    };

    // Check events
    (exportData.events || []).forEach((event, index) => {
      checkMetadata(event.metadata as Record<string, unknown> | undefined, `$.data.events[${index}]`);
    });

    // Check arcs
    (exportData.arcs || []).forEach((arc, index) => {
      checkMetadata(arc.metadata as Record<string, unknown> | undefined, `$.data.arcs[${index}]`);
    });
  }

  /**
   * An event's or an arc's confidence is `metadata.confidence`, a number from
   * 0 to 1. One that is not is kept with a warning, not refused: a graph from
   * before the rule can hold it, and its own export must import.
   */
  private warnOfConfidence(kind: 'Event' | 'Arc', entity: object, path: string, warnings: ImportWarning[]): void {
    const { confidence: misplaced, metadata } = entity as { confidence?: unknown; metadata?: unknown };
    if (misplaced !== undefined && misplaced !== null) {
      warnings.push({
        path: `${path}.confidence`,
        message: `${kind} confidence is not read here: it belongs in metadata.confidence`,
        code: 'INVALID_VALUE',
      });
    }
    const confidence = (metadata as { confidence?: unknown } | null | undefined)?.confidence ?? null;
    if (confidence !== null && !isScore(confidence)) {
      warnings.push({
        path: `${path}.metadata.confidence`,
        message: `${kind} metadata.confidence should be a number from 0 to 1; it is kept as given`,
        code: 'INVALID_VALUE',
      });
    }
  }

  private validateEvents(
    events: unknown,
    errors: ImportError[],
    warnings: ImportWarning[],
    world?: WorldCalendarSet
  ): void {
    if (!Array.isArray(events)) {
      errors.push({
        path: '$.data.events',
        message: 'Events must be an array',
        code: 'INVALID_TYPE',
      });
      return;
    }

    if (events.length === 0) {
      warnings.push({
        path: '$.data.events',
        message: 'Events array is empty',
        code: 'EMPTY_COLLECTION',
      });
    }

    const seenIds = new Set<string>();

    events.forEach((event, index) => {
      const path = `$.data.events[${index}]`;

      if (!event || typeof event !== 'object') {
        errors.push({ path, message: 'Event must be an object', code: 'INVALID_TYPE' });
        return;
      }

      const e = event as ExportedEvent;

      // Required fields
      if (!e.id || typeof e.id !== 'string') {
        errors.push({ path: `${path}.id`, message: 'Event id is required', code: 'MISSING_FIELD' });
      } else if (seenIds.has(e.id)) {
        errors.push({
          path: `${path}.id`,
          message: `Duplicate event id: ${e.id}`,
          code: 'DUPLICATE_ID',
        });
      } else {
        seenIds.add(e.id);
      }

      if (!isText(e.description)) {
        errors.push({
          path: `${path}.description`,
          message: 'Event description is required',
          code: 'MISSING_FIELD',
        });
      }

      if (!isText(e.actor)) {
        errors.push({
          path: `${path}.actor`,
          message: 'Event actor is required',
          code: 'MISSING_FIELD',
        });
      }

      if (!isText(e.target)) {
        errors.push({
          path: `${path}.target`,
          message: 'Event target is required',
          code: 'MISSING_FIELD',
        });
      }

      if (!e.timestamp || typeof e.timestamp !== 'string') {
        errors.push({
          path: `${path}.timestamp`,
          message: 'Event timestamp is required',
          code: 'MISSING_FIELD',
        });
      } else if (!readImportedTime(e.timestamp, world, 'start')) {
        errors.push({
          path: `${path}.timestamp`,
          message: `Event timestamp: ${unreadDateReason(world, e.timestamp)}`,
          code: 'INVALID_VALUE',
        });
      } else {
        const date = toInstant(readImportedTime(e.timestamp, world, 'start')!.iso);
        if (!world && date > new Date()) {
          warnings.push({
            path: `${path}.timestamp`,
            message: `Event timestamp is in the future: ${e.timestamp}`,
            code: 'FUTURE_DATE',
          });
        }
      }

      // `metadata` is an object (absent or null for none): anything else
      // would be dropped by the import, or spread as characters.
      if (
        e.metadata !== undefined &&
        e.metadata !== null &&
        (typeof e.metadata !== 'object' || Array.isArray(e.metadata))
      ) {
        errors.push({ path: `${path}.metadata`, message: 'Event metadata must be an object', code: 'INVALID_TYPE' });
      }
      this.warnOfConfidence('Event', e, path, warnings);

      // `sourceRef` is a string in the format; a number or object would be
      // stored under that string-typed field and re-exported unchanged.
      if (e.sourceRef !== undefined && typeof e.sourceRef !== 'string') {
        warnings.push({
          path: `${path}.sourceRef`,
          message: 'sourceRef must be a string and was dropped',
          code: 'INVALID_VALUE',
        });
      }
    });
  }

  private validateArcs(
    arcs: unknown,
    errors: ImportError[],
    warnings: ImportWarning[],
    world?: WorldCalendarSet
  ): void {
    if (!Array.isArray(arcs)) {
      errors.push({
        path: '$.data.arcs',
        message: 'Arcs must be an array',
        code: 'INVALID_TYPE',
      });
      return;
    }

    const seenIds = new Set<string>();
    const arcIds = new Set<string>();
    const arcLevels = new Map<string, number>();
    const arcParents = new Map<string, string | null>();

    // First pass: collect all arc IDs, levels, and parent relationships
    arcs.forEach((arc) => {
      if (arc && typeof arc === 'object') {
        const a = arc as ExportedArc;
        if (a.id) {
          arcIds.add(a.id);
          if (typeof a.level === 'number') {
            arcLevels.set(a.id, a.level);
          }
          arcParents.set(a.id, a.parent_arc_id || null);
        }
      }
    });

    // FIX #3: Check for circular references in arc hierarchy
    const detectCircularReference = (arcId: string): string[] | null => {
      const visited = new Set<string>();
      let current: string | null = arcId;
      const path: string[] = [];

      while (current) {
        if (visited.has(current)) {
          // Found a cycle - return the path
          path.push(current);
          return path;
        }
        visited.add(current);
        path.push(current);
        current = arcParents.get(current) || null;
      }
      return null;
    };

    // Check each arc for circular references
    for (const arcId of arcIds) {
      const cycle = detectCircularReference(arcId);
      if (cycle && cycle.length > 1 && cycle[0] === cycle[cycle.length - 1]) {
        // Find the index of this arc for error path
        const arcIndex = arcs.findIndex((a) => (a as ExportedArc).id === arcId);
        errors.push({
          path: `$.data.arcs[${arcIndex}]`,
          message: `Circular arc reference detected: ${cycle.join(' → ')}`,
          code: 'ARC_HIERARCHY_VIOLATION',
        });
        // Only report once per cycle
        break;
      }
    }

    arcs.forEach((arc, index) => {
      const path = `$.data.arcs[${index}]`;

      if (!arc || typeof arc !== 'object') {
        errors.push({ path, message: 'Arc must be an object', code: 'INVALID_TYPE' });
        return;
      }

      const a = arc as ExportedArc;

      // Required fields
      if (!a.id || typeof a.id !== 'string') {
        errors.push({ path: `${path}.id`, message: 'Arc id is required', code: 'MISSING_FIELD' });
      } else if (seenIds.has(a.id)) {
        errors.push({
          path: `${path}.id`,
          message: `Duplicate arc id: ${a.id}`,
          code: 'DUPLICATE_ID',
        });
      } else {
        seenIds.add(a.id);
      }

      if (!isText(a.name)) {
        errors.push({ path: `${path}.name`, message: 'Arc name is required', code: 'MISSING_FIELD' });
      }

      if (!a.start_time || typeof a.start_time !== 'string') {
        errors.push({
          path: `${path}.start_time`,
          message: 'Arc start_time is required',
          code: 'MISSING_FIELD',
        });
      } else if (!readImportedTime(a.start_time, world, 'start')) {
        errors.push({
          path: `${path}.start_time`,
          message: `Arc start_time: ${unreadDateReason(world, a.start_time)}`,
          code: 'INVALID_VALUE',
        });
      }

      if (!a.end_time || typeof a.end_time !== 'string') {
        errors.push({
          path: `${path}.end_time`,
          message: 'Arc end_time is required',
          code: 'MISSING_FIELD',
        });
      } else if (!readImportedTime(a.end_time, world, 'end')) {
        errors.push({
          path: `${path}.end_time`,
          message: `Arc end_time: ${unreadDateReason(world, a.end_time)}`,
          code: 'INVALID_VALUE',
        });
      }

      // Validate temporal consistency
      if (a.start_time && a.end_time) {
        const start = toInstant(readImportedTime(a.start_time, world, 'start')?.iso ?? NaN);
        const end = toInstant(readImportedTime(a.end_time, world, 'end')?.iso ?? NaN);
        const problem =
          !isNaN(start.getTime()) && !isNaN(end.getTime()) ? arcSpanProblem(compareInstants(start, end)) : null;
        if (problem === 'starts after it ends') {
          errors.push({
            path: `${path}`,
            message: `Arc start_time (${a.start_time}) is after end_time (${a.end_time})`,
            code: 'TEMPORAL_VIOLATION',
          });
        } else if (problem === 'does not last') {
          // The Arc model refuses one that does not last, so the live store could not hold it.
          errors.push({
            path: `${path}`,
            message: `Arc start_time and end_time are the same instant (${a.start_time}): an arc must end after it starts`,
            code: 'TEMPORAL_VIOLATION',
          });
        }
      }

      if (a.sourceRef !== undefined && typeof a.sourceRef !== 'string') {
        warnings.push({
          path: `${path}.sourceRef`,
          message: 'sourceRef must be a string and was dropped',
          code: 'INVALID_VALUE',
        });
      }

      this.warnOfConfidence('Arc', a, path, warnings);

      // Validate level
      if (!isArcLevel(a.level)) {
        errors.push({
          path: `${path}.level`,
          message: 'Arc level must be a non-negative integer',
          code: 'INVALID_VALUE',
        });
      }

      // Validate parent reference and hierarchy
      if (a.parent_arc_id !== null && a.parent_arc_id !== undefined) {
        if (typeof a.parent_arc_id !== 'string') {
          errors.push({
            path: `${path}.parent_arc_id`,
            message: 'Arc parent_arc_id must be a string or null',
            code: 'INVALID_TYPE',
          });
        } else if (!arcIds.has(a.parent_arc_id)) {
          errors.push({
            path: `${path}.parent_arc_id`,
            message: `Arc references non-existent parent: ${a.parent_arc_id}`,
            code: 'ORPHAN_REFERENCE',
          });
        } else {
          // Validate hierarchy: child level should be parent level + 1
          const parentLevel = arcLevels.get(a.parent_arc_id);
          if (parentLevel !== undefined && a.level !== parentLevel + 1) {
            errors.push({
              path: `${path}.level`,
              message: `Arc level (${a.level}) should be parent level (${parentLevel}) + 1`,
              code: 'ARC_HIERARCHY_VIOLATION',
            });
          }
        }
      } else if (a.level !== 0) {
        // Root arcs should have level 0
        errors.push({
          path: `${path}.level`,
          message: `Root arc (no parent) should have level 0, got ${a.level}`,
          code: 'ARC_HIERARCHY_VIOLATION',
        });
      }
    });
  }

  private validateRelationships(
    relationships: unknown,
    events: unknown,
    errors: ImportError[],
    warnings: ImportWarning[]
  ): void {
    if (!Array.isArray(relationships)) {
      errors.push({
        path: '$.data.causalRelationships',
        message: 'Causal relationships must be an array',
        code: 'INVALID_TYPE',
      });
      return;
    }

    // Build event map for reference validation
    const eventIds = new Set<string>();
    const eventTimestamps = new Map<string, Date>();

    if (Array.isArray(events)) {
      events.forEach((e) => {
        if (e && typeof e === 'object') {
          const event = e as ExportedEvent;
          if (event.id) {
            eventIds.add(event.id);
            if (event.timestamp) {
              eventTimestamps.set(event.id, toInstant(event.timestamp));
            }
          }
        }
      });
    }

    const seenIds = new Set<string>();

    relationships.forEach((rel, index) => {
      const path = `$.data.causalRelationships[${index}]`;

      if (!rel || typeof rel !== 'object') {
        errors.push({ path, message: 'Relationship must be an object', code: 'INVALID_TYPE' });
        return;
      }

      const r = rel as ExportedRelationship;

      // Required fields
      if (!r.id || typeof r.id !== 'string') {
        errors.push({
          path: `${path}.id`,
          message: 'Relationship id is required',
          code: 'MISSING_FIELD',
        });
      } else if (seenIds.has(r.id)) {
        errors.push({
          path: `${path}.id`,
          message: `Duplicate relationship id: ${r.id}`,
          code: 'DUPLICATE_ID',
        });
      } else {
        seenIds.add(r.id);
      }

      // Validate cause event reference
      if (!r.cause_event_id || typeof r.cause_event_id !== 'string') {
        errors.push({
          path: `${path}.cause_event_id`,
          message: 'Relationship cause_event_id is required',
          code: 'MISSING_FIELD',
        });
      } else if (!r.causeGraphId && !eventIds.has(r.cause_event_id)) {
        // Only check local references (cross-graph refs have causeGraphId)
        errors.push({
          path: `${path}.cause_event_id`,
          message: `Relationship references non-existent cause event: ${r.cause_event_id}`,
          code: 'ORPHAN_REFERENCE',
        });
      }

      // FIX #2: Validate cross-graph reference format (actual graph existence checked async)
      if (r.causeGraphId && typeof r.causeGraphId !== 'string') {
        errors.push({
          path: `${path}.causeGraphId`,
          message: 'causeGraphId must be a string',
          code: 'INVALID_TYPE',
        });
      }

      // Validate effect event reference
      if (!r.effect_event_id || typeof r.effect_event_id !== 'string') {
        errors.push({
          path: `${path}.effect_event_id`,
          message: 'Relationship effect_event_id is required',
          code: 'MISSING_FIELD',
        });
      } else if (!r.effectGraphId && !eventIds.has(r.effect_event_id)) {
        errors.push({
          path: `${path}.effect_event_id`,
          message: `Relationship references non-existent effect event: ${r.effect_event_id}`,
          code: 'ORPHAN_REFERENCE',
        });
      }

      // FIX #2: Validate cross-graph reference format (actual graph existence checked async)
      if (r.effectGraphId && typeof r.effectGraphId !== 'string') {
        errors.push({
          path: `${path}.effectGraphId`,
          message: 'effectGraphId must be a string',
          code: 'INVALID_TYPE',
        });
      }

      // Check causal consistency (cause must be before or equal to effect)
      if (r.cause_event_id && r.effect_event_id && !r.causeGraphId && !r.effectGraphId) {
        const causeTime = eventTimestamps.get(r.cause_event_id);
        const effectTime = eventTimestamps.get(r.effect_event_id);
        if (causeTime && effectTime && isTemporalInversion(causeTime, effectTime)) {
          errors.push({
            path: `${path}`,
            message: `Causal paradox: cause event (${r.cause_event_id}) occurs after effect event (${r.effect_event_id})`,
            code: 'CAUSAL_PARADOX',
          });
        }
      }

      // Validate weight
      if (typeof r.weight !== 'number' || r.weight < 0 || r.weight > 1) {
        errors.push({
          path: `${path}.weight`,
          message: 'Relationship weight must be a number between 0 and 1',
          code: 'INVALID_VALUE',
        });
      }

      // Validate confidence
      if (typeof r.confidence !== 'number' || r.confidence < 0 || r.confidence > 1) {
        errors.push({
          path: `${path}.confidence`,
          message: 'Relationship confidence must be a number between 0 and 1',
          code: 'INVALID_VALUE',
        });
      } else if (r.confidence < 0.5) {
        warnings.push({
          path: `${path}.confidence`,
          message: `Low confidence relationship: ${r.confidence}`,
          code: 'LOW_CONFIDENCE',
        });
      }

      // A link made now always has evidence. One exported before that rule
      // may not: it is still imported, with a placeholder, and reported here.
      if (!hasLinkEvidence(r.evidence)) {
        warnings.push({
          path: `${path}.evidence`,
          message: `Relationship has no evidence; it is imported with "${NO_EVIDENCE_PLACEHOLDER}"`,
          code: 'MISSING_EVIDENCE',
        });
      }

      // Validate relationship_type
      const validTypes = ['direct', 'indirect', 'contributory'];
      if (!r.relationship_type || !validTypes.includes(r.relationship_type)) {
        errors.push({
          path: `${path}.relationship_type`,
          message: `Invalid relationship_type. Must be one of: ${validTypes.join(', ')}`,
          code: 'INVALID_VALUE',
        });
      }
    });
  }

  // NOTE: `_warnings` is accepted for symmetry with the other validate* helpers;
  // pressure checks currently only ever produce errors.
  private validatePressures(
    pressures: unknown,
    events: unknown,
    arcs: unknown,
    errors: ImportError[],
    _warnings: ImportWarning[]
  ): void {
    if (!pressures || !Array.isArray(pressures)) {
      // Pressures are optional
      return;
    }

    const eventIds = new Set<string>();
    const arcIds = new Set<string>();

    if (Array.isArray(events)) {
      events.forEach((e) => {
        if (e && typeof e === 'object' && (e as ExportedEvent).id) {
          eventIds.add((e as ExportedEvent).id);
        }
      });
    }

    if (Array.isArray(arcs)) {
      arcs.forEach((a) => {
        if (a && typeof a === 'object' && (a as ExportedArc).id) {
          arcIds.add((a as ExportedArc).id);
        }
      });
    }

    const seenIds = new Set<string>();

    pressures.forEach((pressure, index) => {
      const path = `$.data.inferredPressures[${index}]`;

      if (!pressure || typeof pressure !== 'object') {
        errors.push({ path, message: 'Pressure must be an object', code: 'INVALID_TYPE' });
        return;
      }

      const p = pressure as ExportedPressure;

      if (!p.id || typeof p.id !== 'string') {
        errors.push({
          path: `${path}.id`,
          message: 'Pressure id is required',
          code: 'MISSING_FIELD',
        });
      } else if (seenIds.has(p.id)) {
        errors.push({
          path: `${path}.id`,
          message: `Duplicate pressure id: ${p.id}`,
          code: 'DUPLICATE_ID',
        });
      } else {
        seenIds.add(p.id);
      }

      for (const field of ['evidence_event_ids', 'affected_arc_ids'] as const) {
        const named: unknown = p[field];
        if (named === undefined || named === null || Array.isArray(named)) continue;
        errors.push({
          path: `${path}.${field}`,
          message: `Pressure ${field} must be a list of ids`,
          code: 'INVALID_TYPE',
        });
      }

      // Validate evidence_event_ids - now errors instead of warnings
      if (Array.isArray(p.evidence_event_ids)) {
        p.evidence_event_ids.forEach((eventId, i) => {
          if (!eventIds.has(eventId)) {
            errors.push({
              path: `${path}.evidence_event_ids[${i}]`,
              message: `Pressure references non-existent event: ${eventId}`,
              code: 'ORPHAN_REFERENCE',
            });
          }
        });
      }

      // Validate affected_arc_ids - now errors instead of warnings
      if (Array.isArray(p.affected_arc_ids)) {
        p.affected_arc_ids.forEach((arcId, i) => {
          if (!arcIds.has(arcId)) {
            errors.push({
              path: `${path}.affected_arc_ids[${i}]`,
              message: `Pressure references non-existent arc: ${arcId}`,
              code: 'ORPHAN_REFERENCE',
            });
          }
        });
      }

      // Validate pressure_type
      const validTypes = ['economic', 'social', 'environmental', 'political'];
      if (!p.pressure_type || !validTypes.includes(p.pressure_type)) {
        errors.push({
          path: `${path}.pressure_type`,
          message: `Invalid pressure_type. Must be one of: ${validTypes.join(', ')}`,
          code: 'INVALID_VALUE',
        });
      }
    });
  }

  private validateProvenance(provenance: unknown, warnings: ImportWarning[]): void {
    if (!provenance || typeof provenance !== 'object') {
      return;
    }

    const prov = provenance as Record<string, unknown>;

    if (!Array.isArray(prov.sources) || prov.sources.length === 0) {
      warnings.push({
        path: '$.provenance.sources',
        message: 'No provenance sources included',
        code: 'MISSING_PROVENANCE',
      });
    }
  }

  private calculateSummary(data: ExportData): ImportSummary {
    const events = data.events || [];
    const arcs = data.arcs || [];

    // Calculate temporal range
    let minDate: Date | null = null;
    let maxDate: Date | null = null;
    const actors = new Set<string>();

    // Plain `for...of` loops (not forEach callbacks) so that the minDate/maxDate
    // assignments are visible to control-flow analysis at the read below.
    for (const e of events) {
      if (e.timestamp) {
        const date = toInstant(e.timestamp);
        if (!isNaN(date.getTime())) {
          if (!minDate || compareInstants(date, minDate) < 0) minDate = date;
          if (!maxDate || compareInstants(date, maxDate) > 0) maxDate = date;
        }
      }
      if (e.actor) actors.add(e.actor);
    }

    for (const a of arcs) {
      if (a.start_time) {
        const date = toInstant(a.start_time);
        if (!isNaN(date.getTime())) {
          if (!minDate || compareInstants(date, minDate) < 0) minDate = date;
        }
      }
      if (a.end_time) {
        const date = toInstant(a.end_time);
        if (!isNaN(date.getTime())) {
          if (!maxDate || compareInstants(date, maxDate) > 0) maxDate = date;
        }
      }
    }

    return {
      eventCount: events.length,
      arcCount: arcs.length,
      relationshipCount: (data.causalRelationships || []).length,
      pressureCount: (data.inferredPressures || []).length,
      crossRefCount: (data.crossGraphRefs || []).length,
      temporalRange: minDate && maxDate ? { start: minDate.toISOString(), end: maxDate.toISOString() } : undefined,
      actors: Array.from(actors),
    };
  }

  private createValidationResult(
    valid: boolean,
    errors: ImportError[],
    warnings: ImportWarning[],
    summary?: ImportSummary
  ): ImportValidationResult {
    return {
      valid,
      errors,
      warnings,
      summary: summary || {
        eventCount: 0,
        arcCount: 0,
        relationshipCount: 0,
        pressureCount: 0,
        crossRefCount: 0,
        actors: [],
      },
    };
  }

  // ==========================================================================
  // Temporal Constraint Validation
  // ==========================================================================

  /**
   * Validate temporal constraints across the import data
   * - Events within their arc boundaries (FIX #1)
   * - Arc hierarchy consistency (parent contains child)
   * - NaN date handling (FIX B#20)
   */
  validateTemporalConstraints(data: AlthistoryExport, calendar?: WorldCalendarSet): ImportError[] {
    const errors: ImportError[] = [];
    // An event by what happened, and dates as the graph writes them (Req 18).
    const named = momentText(calendar);
    const when = (text: string | undefined, metadata?: unknown): string =>
      named(text ? toInstant(text) : undefined, metadata);
    const exportData = data.data;

    // Build arc map with parsed dates
    const arcMap = new Map<string, ExportedArc>();
    const arcDates = new Map<string, { start: Date; end: Date }>();
    (exportData.arcs || []).forEach((arc) => {
      arcMap.set(arc.id, arc);
      const start = toInstant(arc.start_time);
      const end = toInstant(arc.end_time);
      // FIX B#20: Only store valid dates
      if (!isNaN(start.getTime()) && !isNaN(end.getTime())) {
        arcDates.set(arc.id, { start, end });
      }
    });

    // Build event index for arc membership lookup
    const eventArcMembership = new Map<string, string[]>();
    (exportData.events || []).forEach((event) => {
      const arcIds = (event.metadata as Record<string, unknown> | undefined)?.arc_ids;
      if (Array.isArray(arcIds)) eventArcMembership.set(event.id, arcIds as string[]);
    });

    // FIX #1: Validate events within arc boundaries
    (exportData.events || []).forEach((event, index) => {
      const eventTime = toInstant(event.timestamp);
      // FIX B#20: Skip NaN dates
      if (isNaN(eventTime.getTime())) {
        errors.push({
          path: `$.data.events[${index}].timestamp`,
          message: `Event "${event.id}" has invalid timestamp that cannot be parsed`,
          code: 'INVALID_VALUE',
        });
        return;
      }

      // Check if event falls within any arc it's assigned to
      const assignedArcs = eventArcMembership.get(event.id) || [];
      for (const arcId of assignedArcs) {
        const arcBounds = arcDates.get(arcId);
        if (arcBounds) {
          if (compareInstants(eventTime, arcBounds.start) < 0 || compareInstants(eventTime, arcBounds.end) > 0) {
            const arc = arcMap.get(arcId);
            errors.push({
              path: `$.data.events[${index}]`,
              message: `Event "${shortName(event.description || event.id)}" (${when(event.timestamp, event.metadata)}) is outside arc "${shortName(arc?.name || arcId)}" boundaries (${when(arc?.start_time)} to ${when(arc?.end_time)})`,
              code: 'TEMPORAL_VIOLATION',
            });
          }
        }
      }
    });

    // Validate arc hierarchy (parent must contain child temporally)
    (exportData.arcs || []).forEach((arc, index) => {
      if (arc.parent_arc_id) {
        const parent = arcMap.get(arc.parent_arc_id);
        if (parent) {
          const childStart = toInstant(arc.start_time);
          const childEnd = toInstant(arc.end_time);
          const parentStart = toInstant(parent.start_time);
          const parentEnd = toInstant(parent.end_time);

          // FIX B#20: Check for NaN before comparing
          if (isNaN(childStart.getTime()) || isNaN(childEnd.getTime())) {
            errors.push({
              path: `$.data.arcs[${index}]`,
              message: `Arc "${arc.name}" has invalid date that cannot be parsed`,
              code: 'INVALID_VALUE',
            });
            return;
          }

          if (isNaN(parentStart.getTime()) || isNaN(parentEnd.getTime())) {
            // Parent has invalid dates, already caught in format validation
            return;
          }

          if (compareInstants(childStart, parentStart) < 0 || compareInstants(childEnd, parentEnd) > 0) {
            errors.push({
              path: `$.data.arcs[${index}]`,
              message: `Arc "${shortName(arc.name)}" (${when(arc.start_time)} to ${when(arc.end_time)}) extends outside parent arc "${shortName(parent.name)}" boundaries (${when(parent.start_time)} to ${when(parent.end_time)})`,
              code: 'TEMPORAL_VIOLATION',
            });
          }
        }
      }
    });

    return errors;
  }

  /**
   * The references into graphs that are not here. A reference is a note on an
   * entity and joins nothing, so it is kept, with a warning: the graph may be
   * on the server the file came from, or have been deleted since.
   */
  private async unresolvedReferenceWarnings(data: ExportData): Promise<ImportWarning[]> {
    if (!Array.isArray(data.crossGraphRefs)) return [];
    const there = new Map<string, boolean>();
    const warnings: ImportWarning[] = [];
    for (const [index, ref] of data.crossGraphRefs.entries()) {
      const graphId: unknown = ref?.referencedGraphId;
      if (typeof graphId !== 'string' || graphId === '') continue;
      if (!there.has(graphId))
        there.set(graphId, (await this.graphRepository.findById(graphId).catch(() => null)) !== null);
      if (there.get(graphId)) continue;
      warnings.push({
        path: `$.data.crossGraphRefs[${index}].referencedGraphId`,
        message: `The reference from ${ref.localEntityType} "${ref.localEntityId}" is to a graph that is not here (${graphId}); it is kept as it is`,
        code: 'REFERENCE_NOT_FOUND',
      });
    }
    return warnings;
  }

  /**
   * FIX #2: Validate cross-graph references
   * Checks that the graphs links name actually exist
   */
  async validateCrossGraphReferences(data: AlthistoryExport): Promise<ImportError[]> {
    const errors: ImportError[] = [];
    const exportData = data.data;
    const checkedGraphs = new Map<string, boolean>();

    // Helper to check if graph exists (with caching)
    const graphExists = async (graphId: string): Promise<boolean> => {
      if (checkedGraphs.has(graphId)) {
        return checkedGraphs.get(graphId)!;
      }
      try {
        const graph = await this.graphRepository.findById(graphId);
        const exists = graph !== null && graph.status !== 'deleted';
        checkedGraphs.set(graphId, exists);
        return exists;
      } catch {
        checkedGraphs.set(graphId, false);
        return false;
      }
    };

    // Check relationships with cross-graph references
    for (let i = 0; i < (exportData.causalRelationships || []).length; i++) {
      const rel = exportData.causalRelationships[i];
      const path = `$.data.causalRelationships[${i}]`;

      if (rel.causeGraphId) {
        const exists = await graphExists(rel.causeGraphId);
        if (!exists) {
          errors.push({
            path: `${path}.causeGraphId`,
            message: `Cross-graph reference to non-existent graph: ${rel.causeGraphId}`,
            code: 'ORPHAN_REFERENCE',
          });
        }
      }

      if (rel.effectGraphId) {
        const exists = await graphExists(rel.effectGraphId);
        if (!exists) {
          errors.push({
            path: `${path}.effectGraphId`,
            message: `Cross-graph reference to non-existent graph: ${rel.effectGraphId}`,
            code: 'ORPHAN_REFERENCE',
          });
        }
      }
    }

    return errors;
  }

  // ==========================================================================
  // Conflict Detection
  // ==========================================================================

  /**
   * Load a graph's current contents as entity lists.
   *
   * This replaces the previous `graphRepository.resolveGraphData(...)` calls. No such
   * method exists on GraphRepository, so every call site threw a TypeError that the
   * surrounding catch swallowed: conflict detection, preview and replace-mode deletes
   * all behaved as though the target graph were permanently empty. `checkout` is the
   * repository's read path for the latest version (the same one GraphService.getGraphData
   * uses) and yields an empty graph when the graph has no versions.
   */
  /**
   * What importing `importData` with `options` would do, worked out and
   * judged without writing anything: the checks of the document, the
   * conflicts with the graph it goes into, the plan of what is written (see
   * `planImport`), and the one judgement of the causal order the plan ends
   * with (`judgeImportPlan`). The import writes the plan this returns, and
   * nothing else; the dry checks answer with its errors (`checkImport`), so
   * they say what the import will.
   */
  private async resolveImport(
    importData: AlthistoryExport,
    options: ImportOptions,
    jobId?: string
  ): Promise<ResolvedImport> {
    const target = options.mode === 'create-new' ? undefined : options.graphId;
    let conflicts: ImportConflict[] = [];

    await this.updateJobProgress(jobId, 5, 'Validating format...');
    // Dates are read with the calendars of the graph they go into, and a link
    // that names that graph for an end names the graph it lands in: the
    // document is read so once, for the checks and the plan alike.
    const calendar = await this.targetCalendar(importData, options);
    // An arc's parent named only in its metadata is its parent, for every
    // check and the write, as the CLI's import reads it.
    const local = withRecordedParents(withoutOwnGraphIds(importData, target));
    let graph = emptyGraphState();
    if (target) {
      try {
        graph = await this.loadExistingGraph(target, options.mode);
      } catch (error) {
        // A graph with no version yet holds nothing.
        rethrowDamage(error);
      }
    }
    const validation = await this.validateFormat(local, calendar ?? null);
    const { warnings, summary } = validation;
    const refused = (errors: ImportError[]): Extract<ResolvedImport, { ok: false }> => ({
      ok: false,
      errors,
      warnings,
      summary,
      conflicts,
    });
    const held = new Set(graph.events.map((event) => event.id));
    const heldArcs = new Set(graph.arcs.map((arc) => arc.id));
    const sections = (
      local as { data?: { arcs?: unknown; causalRelationships?: unknown; inferredPressures?: unknown } } | null
    )?.data;
    const links = sections?.causalRelationships;
    const pressures = sections?.inferredPressures;
    const endOf = (index: string, end: string): unknown =>
      Array.isArray(links)
        ? (links[Number(index)] as Record<string, unknown> | undefined)?.[`${end}_event_id`]
        : undefined;
    const namedBy = (index: string, list: string, at: string): unknown => {
      const named = Array.isArray(pressures)
        ? (pressures[Number(index)] as Record<string, unknown> | undefined)?.[list]
        : undefined;
      return Array.isArray(named) ? named[Number(at)] : undefined;
    };
    const formatErrors = validation.errors.filter((error) => {
      // A link's order is judged once, on the plan, at the dates the import ends with.
      if (error.code === 'CAUSAL_PARADOX' && /^\$\.data\.causalRelationships\[\d+\]$/.test(error.path)) return false;
      if (error.code !== 'ORPHAN_REFERENCE' || options.mode !== 'merge') return true;
      // A merge's link may join an event the graph already holds, an arc sit
      // under one of its arcs, and a pressure name one of its events or arcs
      // (as the CLI's import allows): the plan judges the graph they end in.
      const end = /^\$\.data\.causalRelationships\[(\d+)\]\.(cause|effect)_event_id$/.exec(error.path);
      if (end) return !held.has(String(endOf(end[1]!, end[2]!)));
      const parent = /^\$\.data\.arcs\[(\d+)\]\.parent_arc_id$/.exec(error.path);
      if (parent) {
        const arc = Array.isArray(sections?.arcs)
          ? (sections.arcs[Number(parent[1])] as Record<string, unknown> | undefined)
          : undefined;
        return !heldArcs.has(String(arc?.parent_arc_id));
      }
      const named = /^\$\.data\.inferredPressures\[(\d+)\]\.(evidence_event_ids|affected_arc_ids)\[(\d+)\]$/.exec(
        error.path
      );
      if (named)
        return !(named[2] === 'evidence_event_ids' ? held : heldArcs).has(
          String(namedBy(named[1]!, named[2]!, named[3]!))
        );
      return true;
    });
    if (formatErrors.length > 0) return refused(formatErrors);
    this.stopIfAsked(jobId);
    // Checked (its checksum too); from here on each date is the instant it names.
    const document = readImportedDates(local, calendar);

    await this.updateJobProgress(jobId, 15, 'Validating temporal constraints...');
    const temporalErrors = this.validateTemporalConstraints(document, calendar);
    if (temporalErrors.length > 0) return refused(temporalErrors);
    this.stopIfAsked(jobId);

    // FIX #2: Validate cross-graph references
    await this.updateJobProgress(jobId, 20, 'Validating cross-graph references...');
    const crossGraphErrors = await this.validateCrossGraphReferences(document);
    if (crossGraphErrors.length > 0) return refused(crossGraphErrors);
    this.stopIfAsked(jobId);

    await this.updateJobProgress(jobId, 25, 'Detecting conflicts...');
    const planned = await this.planDocument(document, options, graph);
    conflicts = planned.conflicts;
    if (!planned.ok) return { ...refused(planned.errors), plan: planned.plan };
    // A link or a pressure left out with an event the import skips (or a
    // pressure's event or arc taken out of it) is said, not dropped silently.
    const leftOut = planWarnings(planned.plan).map((warning): ImportWarning => ({ ...warning }));
    return { ok: true, plan: planned.plan, document, warnings: [...warnings, ...leftOut], summary, conflicts };
  }

  /**
   * The plan of a document already read and checked, against the graph it
   * goes into: an id the graph uses for the other kind of entity is refused,
   * the conflicts with the graph are found and settled (by the resolution, or
   * under `manual` by the choice made for each, every error-level one needing
   * one), the plan is made and the graph it ends with judged. Both importers
   * plan with this -- this service's, and the CLI's direct one -- so they
   * write the same thing. `graph` is the target as it is (its head), read
   * here when not given; it is read once for all of this.
   */
  async planDocument(
    document: AlthistoryExport,
    options: Pick<ImportOptions, 'mode' | 'graphId' | 'conflictResolution' | 'manualResolutions'>,
    graph?: ImportGraphState
  ): Promise<PlannedDocument> {
    const target = options.mode === 'create-new' ? undefined : options.graphId;
    const state = graph ?? (target ? await this.graphState(target, options.mode) : emptyGraphState());
    // An event and an arc share one id namespace in the live store: an id the
    // target graph uses for the other kind is refused under every resolution.
    const otherKindErrors = target ? this.otherKindIdErrors(document, state, options.mode) : [];
    if (otherKindErrors.length > 0) return { ok: false, errors: otherKindErrors, conflicts: [] };

    // Dates are named, here and in what the judgement says, in the graph's world calendars (a new graph's: the document's).
    const calendar = await this.targetCalendar(document, { graphId: target, mode: options.mode });
    document = withPressuresIn(calendar, document, state.events);
    const conflicts = target ? this.conflictsWith(document, state, options.mode, calendar) : [];
    if (options.conflictResolution === 'manual') {
      // FIX #10: every error-level conflict needs a choice.
      const unresolved = conflicts.filter((c) => c.severity === 'error' && !options.manualResolutions?.[c.id]);
      if (unresolved.length > 0) {
        return {
          ok: false,
          conflicts,
          errors: unresolved.map((c) => ({
            path: `conflict.${c.entityType}.${c.entityId}`,
            message: `Unresolved conflict: ${c.message}`,
            code: c.type.toUpperCase() as ImportErrorCode,
          })),
        };
      }
    }
    // A conflict settles its entity: with a strategy, by the strategy; under
    // `manual`, by the choice made for it. An entity has one conflict at most
    // (`conflictsWith`), so no choice is overridden by another.
    const settled = new Map<string, SettledConflict>();
    for (const conflict of conflicts) {
      const choice =
        options.conflictResolution === 'manual'
          ? options.manualResolutions?.[conflict.id] || conflict.suggestedResolution
          : options.conflictResolution;
      const key = `${conflict.entityType}:${conflict.entityId}`;
      if (settled.has(key))
        throw new Error(`Import conflicts: ${key} has two conflicts; each entity must have one at most`);
      settled.set(key, choice);
    }
    const plan = planImport({
      document,
      graph: state,
      mode: options.mode,
      graphId: target,
      settle: (kind, id) => settled.get(`${kind}:${id}`),
      calendar,
    });
    // A cause after its effect, or a cycle, in the graph the import ends with
    // is refused, whatever settled the conflicts: no choice makes either valid.
    const paradoxes = judgeImportPlan(plan, state);
    if (paradoxes.length > 0) return { ok: false, errors: paradoxes, conflicts, plan };
    return { ok: true, plan, graph: state, conflicts };
  }

  /**
   * The import's answer, without the import: whether `importData` would go
   * in with `options` (its resolution, and under `manual` its choices), and
   * what refuses it. `POST /api/import/validate` and `/validate-incremental`
   * answer with it.
   */
  async checkImport(
    importData: unknown,
    options: ImportOptions
  ): Promise<ImportValidationResult & { conflicts: ImportConflict[] }> {
    await this.requireTarget(options);
    const resolved = await this.resolveImport(importData as AlthistoryExport, options);
    return {
      valid: resolved.ok,
      errors: resolved.ok ? [] : resolved.errors,
      warnings: resolved.warnings,
      summary: resolved.summary,
      conflicts: resolved.conflicts,
    };
  }

  /** A graph as an import finds it (its head), for `planDocument`; one with no version yet holds nothing. */
  async graphState(graphId: string, mode?: ImportMode): Promise<ImportGraphState> {
    return this.loadExistingGraph(graphId, mode).catch((error: unknown) => {
      rethrowDamage(error);
      return emptyGraphState();
    });
  }

  /**
   * The graph an import is judged against. A record that cannot be read is left
   * out of it, and stays in the graph as it is unless the document brings it
   * anew. For a `replace` its id is there, so that it is taken out with the rest.
   * Its pressures say what the app and an export of it say, so that the graph's
   * own export is not taken for a change to them.
   */
  private async loadExistingGraph(graphId: string, mode?: ImportMode): Promise<ExistingGraphData> {
    const unreadable: UnreadableRecord[] = [];
    const stored = await this.graphRepository.checkout(graphId, undefined, { unreadable });
    const data =
      Object.keys(stored.pressures).length === 0
        ? stored
        : withCurrentPressures(
            stored,
            storedCalendarSet((await this.graphRepository.findById(graphId))?.calendar) ?? undefined
          );
    const entities = (kind: keyof ExistingGraphData, type: EntityType): StoredEntity[] => [
      ...this.toEntityList(data[kind]),
      ...unreadable
        .filter((record) => mode === 'replace' && record.type === type)
        .map(({ id }) => ({ id }) as StoredEntity),
    ];
    return {
      events: entities('events', 'event'),
      arcs: entities('arcs', 'arc'),
      relationships: entities('relationships', 'relationship'),
      pressures: entities('pressures', 'pressure'),
    };
  }

  /**
   * Flatten an id-keyed entity map into a list. Entities without a string id are
   * dropped: every consumer below only ever matches and reports on `id`.
   */
  private toEntityList(entities: Record<string, Record<string, unknown>>): StoredEntity[] {
    return Object.values(entities).filter((entity): entity is StoredEntity => typeof entity.id === 'string');
  }

  /**
   * Ids the document uses for one kind of entity that the target graph
   * already uses for the other (an event named like an arc, or the reverse).
   * `replace` clears the graph first, so it cannot collide.
   */
  private otherKindIdErrors(
    importData: AlthistoryExport,
    graphData: ImportGraphState,
    mode: ImportMode
  ): ImportError[] {
    if (mode === 'create-new' || mode === 'replace') return [];
    const arcIds = new Set(graphData.arcs.map((a) => a.id));
    const eventIds = new Set(graphData.events.map((e) => e.id));
    const errors: ImportError[] = [];
    (importData.data.events || []).forEach((event, index) => {
      if (arcIds.has(event.id)) {
        errors.push({
          path: `$.data.events[${index}].id`,
          message: `ID '${event.id}' is used by an arc in the target graph; an event cannot take it`,
          code: 'DUPLICATE_ID',
        });
      }
    });
    (importData.data.arcs || []).forEach((arc, index) => {
      if (eventIds.has(arc.id)) {
        errors.push({
          path: `$.data.arcs[${index}].id`,
          message: `ID '${arc.id}' is used by an event in the target graph; an arc cannot take it`,
          code: 'DUPLICATE_ID',
        });
      }
    });
    return errors;
  }

  /**
   * Detect conflicts between import data and existing graph data
   * Includes deduplication to prevent duplicate conflict entries
   */
  async detectConflicts(
    importData: AlthistoryExport,
    targetGraphId: string,
    mode: ImportMode
  ): Promise<ImportConflict[]> {
    if (mode === 'create-new' || mode === 'replace') return [];
    let graphData: ImportGraphState;
    try {
      graphData = await this.loadExistingGraph(targetGraphId);
    } catch (error) {
      rethrowDamage(error);
      // Graph doesn't exist or error loading - no conflicts
      this.logger.warn('Could not load graph for conflict detection', { graphId: targetGraphId, error });
      return [];
    }
    return this.conflictsWith(
      importData,
      graphData,
      mode,
      await this.targetCalendar(importData, { graphId: targetGraphId, mode })
    );
  }

  /** The conflicts of a document with a graph already read (see `detectConflicts`). */
  private conflictsWith(
    importData: AlthistoryExport,
    graphData: ImportGraphState,
    mode: ImportMode,
    calendar?: WorldCalendarSet
  ): ImportConflict[] {
    const when = momentText(calendar);
    const arcText = (raw: unknown, id: string, start: Date, end: Date): string => {
      const name = (raw as { name?: unknown } | undefined)?.name;
      return `arc "${shortName(typeof name === 'string' && name.trim() ? name : id)}" (${when(start)} to ${when(end)})`;
    };
    const conflicts: ImportConflict[] = [];
    const seenConflictKeys = new Set<string>();

    // No conflicts possible when creating a new graph. Nor in `replace`: the
    // graph becomes the document, so an id it shares with the graph is the
    // document's version (an overwrite, whatever the resolution says) and
    // what the graph holds is no measure of it. Keeping the graph's own copy
    // (`skip`) left it pointing at entities the same import deleted, and
    // `rename` kept both copies.
    if (mode === 'create-new' || mode === 'replace') {
      return conflicts;
    }

    // One conflict per entity, so the one choice made for it is the one that
    // settles it. An entity the graph already holds has its id conflict; a
    // span that does not fit is not a second one (whose suggested `skip`
    // would override the choice made for the first): the import judges the
    // spans the settled plan ends with (`judgeImportPlan`). A temporal
    // conflict is raised only for an entity the graph does not hold, where
    // it is the only one.
    const addConflict = (conflict: ImportConflict) => {
      const key = `${conflict.entityType}-${conflict.entityId}`;
      if (!seenConflictKeys.has(key)) {
        seenConflictKeys.add(key);
        conflicts.push(conflict);
      }
    };

    {
      const exportData = importData.data;
      // Each kind of the graph's entities by id, read once: a find per
      // incoming entity made the check cost the document times the graph.
      const byId = (list: StoredRecord[]): Map<string, StoredRecord> =>
        new Map(list.map((entity) => [entity.id, entity]));
      const graphEvents = byId(graphData.events);
      const graphArcs = byId(graphData.arcs);
      const graphRelationships = byId(graphData.relationships);
      const graphPressures = byId(graphData.pressures);

      // Check for duplicate event IDs
      (exportData.events || []).forEach((event) => {
        const existing = graphEvents.get(event.id);
        if (existing) {
          addConflict({
            id: `conflict-event-${event.id}`,
            type: 'duplicate-id',
            entityType: 'event',
            entityId: event.id,
            existingEntity: existing,
            // SAFETY: ExportedEvent has no index signature, but every field is
            // JSON-serialisable and this payload is only serialised for the client.
            incomingEntity: event as unknown as Record<string, unknown>,
            suggestedResolution: 'skip',
            ...sameOrNot(`Event with ID "${event.id}" already exists`, sameRecord('event', existing, event)),
          });
        }
      });

      // Check for duplicate arc IDs
      (exportData.arcs || []).forEach((arc) => {
        const existing = graphArcs.get(arc.id);
        if (existing) {
          addConflict({
            id: `conflict-arc-${arc.id}`,
            type: 'duplicate-id',
            entityType: 'arc',
            entityId: arc.id,
            existingEntity: existing,
            // SAFETY: ExportedArc has no index signature, but every field is
            // JSON-serialisable and this payload is only serialised for the client.
            incomingEntity: arc as unknown as Record<string, unknown>,
            suggestedResolution: 'skip',
            ...sameOrNot(`Arc with ID "${arc.id}" already exists`, sameRecord('arc', existing, arc)),
          });
        }
      });

      // An id the graph uses for the other kind of entity: refused by the import whatever the resolution.
      for (const error of this.otherKindIdErrors(importData, graphData, mode)) {
        const hit = /^\$\.data\.(events|arcs)\[(\d+)\]\.id$/.exec(error.path);
        if (!hit) continue;
        const entityType = hit[1] === 'events' ? 'event' : 'arc';
        const incoming = (hit[1] === 'events' ? exportData.events : exportData.arcs)?.[Number(hit[2])];
        if (!incoming) continue;
        addConflict({
          id: `conflict-other-kind-${entityType}-${incoming.id}`,
          type: 'duplicate-id',
          severity: 'error',
          entityType,
          entityId: incoming.id,
          incomingEntity: incoming as unknown as Record<string, unknown>,
          suggestedResolution: 'skip',
          message: error.message,
        });
      }

      // Check for duplicate relationship IDs
      (exportData.causalRelationships || []).forEach((rel) => {
        const existing = graphRelationships.get(rel.id);
        if (existing) {
          addConflict({
            id: `conflict-rel-${rel.id}`,
            type: 'duplicate-id',
            entityType: 'relationship',
            entityId: rel.id,
            existingEntity: existing,
            // SAFETY: ExportedRelationship has no index signature, but every field
            // is JSON-serialisable and this payload is only serialised for the client.
            incomingEntity: rel as unknown as Record<string, unknown>,
            suggestedResolution: 'skip',
            ...sameOrNot(`Relationship with ID "${rel.id}" already exists`, sameRecord('relationship', existing, rel)),
          });
        }
      });

      // Check for duplicate pressure IDs: without a conflict, a pressure the
      // graph already holds was replaced under every resolution, `skip` too.
      (exportData.inferredPressures || []).forEach((pressure) => {
        const existing = graphPressures.get(pressure.id);
        if (existing) {
          addConflict({
            id: `conflict-pressure-${pressure.id}`,
            type: 'duplicate-id',
            entityType: 'pressure',
            entityId: pressure.id,
            existingEntity: existing,
            // SAFETY: ExportedPressure has no index signature, but every field
            // is JSON-serialisable and this payload is only serialised for the client.
            incomingEntity: pressure as unknown as Record<string, unknown>,
            suggestedResolution: 'skip',
            ...sameOrNot(
              `Pressure with ID "${pressure.id}" already exists`,
              sameRecord('pressure', existing, pressure)
            ),
          });
        }
      });

      // A cause after its effect is not a conflict to settle: no choice makes
      // an inverted link valid. The import judges the graph it ends with,
      // once its conflicts are settled, and refuses it (see `judgeImportPlan`).

      // Check for temporal boundary violations against existing arcs
      interface ExistingArcBounds {
        readonly raw: Record<string, unknown> & { id: string };
        readonly startTime: Date;
        readonly endTime: Date;
        readonly level: number;
      }
      const existingArcsMap = new Map<string, ExistingArcBounds>();
      graphData.arcs.forEach((arc) => {
        const startRaw = arc.start_time;
        const endRaw = arc.end_time;
        if (
          (typeof startRaw === 'string' || typeof startRaw === 'number') &&
          (typeof endRaw === 'string' || typeof endRaw === 'number')
        ) {
          const startTime = toInstant(startRaw);
          const endTime = toInstant(endRaw);
          if (!isNaN(startTime.getTime()) && !isNaN(endTime.getTime())) {
            existingArcsMap.set(arc.id, {
              raw: arc,
              startTime,
              endTime,
              level: typeof arc.level === 'number' ? arc.level : 0,
            });
          }
        }
      });

      // Incoming events assigned to an existing arc must fall within its boundaries
      (exportData.events || []).forEach((event) => {
        const eventTime = toInstant(event.timestamp);
        if (isNaN(eventTime.getTime())) return;

        const metadata = event.metadata as Record<string, unknown> | undefined;
        const arcIds: string[] = [];
        if (typeof metadata?.arcId === 'string') {
          arcIds.push(metadata.arcId);
        }
        if (Array.isArray(metadata?.arc_ids)) {
          metadata.arc_ids.forEach((id) => {
            if (typeof id === 'string') arcIds.push(id);
          });
        }

        for (const arcId of arcIds) {
          const existingArc = existingArcsMap.get(arcId);
          if (
            existingArc &&
            (compareInstants(eventTime, existingArc.startTime) < 0 ||
              compareInstants(eventTime, existingArc.endTime) > 0)
          ) {
            addConflict({
              id: `conflict-temporal-event-${event.id}`,
              type: 'temporal-violation',
              severity: 'error',
              entityType: 'event',
              entityId: event.id,
              existingEntity: existingArc.raw,
              incomingEntity: event as unknown as Record<string, unknown>,
              suggestedResolution: 'skip',
              message: `Temporal violation: event "${shortName(event.description || event.id)}" (${when(eventTime, event.metadata)}) falls outside its ${arcText(existingArc.raw, arcId, existingArc.startTime, existingArc.endTime)}`,
            });
            break;
          }
        }
      });

      // An arc lies within its own parent's time span, and arcs of different
      // branches overlap freely: an incoming arc is judged against its own
      // parent (an existing arc or another incoming one), and against the
      // existing arcs that name it as their parent.
      // Its parent as the export reads it: the field, then the metadata's.
      const parentOf = (raw: object): string | null => {
        const { parent_arc_id: field, metadata } = raw as { parent_arc_id?: unknown; metadata?: unknown };
        if (typeof field === 'string' && field) return field;
        const recorded =
          metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>).parentArcId : undefined;
        return typeof recorded === 'string' && recorded ? recorded : null;
      };
      const incomingArcs = new Map<string, { start: Date; end: Date; raw: ExportedArc }>();
      (exportData.arcs || []).forEach((arc) => {
        const start = toInstant(arc.start_time);
        const end = toInstant(arc.end_time);
        if (!isNaN(start.getTime()) && !isNaN(end.getTime())) incomingArcs.set(arc.id, { start, end, raw: arc });
      });
      const outside = (inner: { start: Date; end: Date }, outer: { start: Date; end: Date }): boolean =>
        compareInstants(inner.start, outer.start) < 0 || compareInstants(inner.end, outer.end) > 0;
      // The graph's arcs under each parent, read once.
      const existingChildren = new Map<string, Array<[string, ExistingArcBounds]>>();
      for (const entry of existingArcsMap.entries()) {
        const parent = parentOf(entry[1].raw);
        if (!parent) continue;
        const siblings = existingChildren.get(parent);
        if (siblings) siblings.push(entry);
        else existingChildren.set(parent, [entry]);
      }
      incomingArcs.forEach((incoming, arcId) => {
        const parentId = parentOf(incoming.raw);
        // The parent's span as the document gives it and as the graph holds
        // it: which one the import ends with depends on how the parent's own
        // conflict is settled (skip keeps the graph's), so it is flagged when
        // it lies outside either. The import judges the span it ends with.
        const held = parentId ? existingArcsMap.get(parentId) : undefined;
        const parentSpans = [
          ...(parentId && incomingArcs.has(parentId) ? [incomingArcs.get(parentId)!] : []),
          ...(held ? [{ start: held.startTime, end: held.endTime }] : []),
        ];
        const crossed = parentSpans.find((span) => outside(incoming, span));
        if (parentId && crossed) {
          addConflict({
            id: `conflict-temporal-arc-${arcId}`,
            type: 'temporal-violation',
            severity: 'error',
            entityType: 'arc',
            entityId: arcId,
            existingEntity: existingArcsMap.get(parentId)?.raw,
            incomingEntity: incoming.raw as unknown as Record<string, unknown>,
            suggestedResolution: 'skip',
            message: `Temporal violation: ${arcText(incoming.raw, arcId, incoming.start, incoming.end)} lies outside its parent ${arcText(incomingArcs.get(parentId)?.raw ?? held?.raw, parentId, crossed.start, crossed.end)}`,
          });
          return;
        }
        // Existing children of an arc this import replaces must still lie within it.
        for (const [existingId, existingArc] of existingChildren.get(arcId) ?? []) {
          if (existingId === arcId || incomingArcs.has(existingId)) continue;
          if (outside({ start: existingArc.startTime, end: existingArc.endTime }, incoming)) {
            addConflict({
              id: `conflict-temporal-arc-${arcId}`,
              type: 'temporal-violation',
              severity: 'error',
              entityType: 'arc',
              entityId: arcId,
              existingEntity: existingArc.raw,
              incomingEntity: incoming.raw as unknown as Record<string, unknown>,
              suggestedResolution: 'skip',
              message: `Temporal violation: ${arcText(incoming.raw, arcId, incoming.start, incoming.end)} no longer contains its existing child ${arcText(existingArc.raw, existingId, existingArc.startTime, existingArc.endTime)}`,
            });
            break;
          }
        }
      });
    }

    return conflicts;
  }

  // ==========================================================================
  // Import Preview
  // ==========================================================================

  /**
   * What the import would do with `options`, without doing it: the import's
   * own checks and plan, so its counts are the ones the import ends with. A
   * document or a plan the import would refuse says why in `errors`; one that
   * cannot be planned at all counts nothing.
   */
  async preview(importData: AlthistoryExport, options: ImportOptions): Promise<ImportPreview> {
    await this.requireTarget(options);
    const resolved = await this.resolveImport(importData, options);
    const preview: ImportPreview = {
      toCreate: { events: 0, arcs: 0, relationships: 0, pressures: 0 },
      toUpdate: { events: 0, arcs: 0, relationships: 0, pressures: 0 },
      toSkip: { events: 0, arcs: 0, relationships: 0, pressures: 0 },
      toDelete: { events: 0, arcs: 0, relationships: 0, pressures: 0 },
      conflicts: resolved.conflicts,
      errors: resolved.ok ? [] : resolved.errors,
      warnings: resolved.warnings,
    };
    const { plan } = resolved;
    if (!plan) return preview;
    const counts = plannedCounts(plan);
    preview.toCreate = counts.created;
    preview.toUpdate = counts.updated;
    preview.toSkip = counts.skipped;
    for (const kind of ['events', 'arcs', 'relationships', 'pressures'] as const) {
      preview.toDelete[kind] = plan.deletes[kind].length;
    }
    return preview;
  }

  // ==========================================================================
  // Import Execution
  // ==========================================================================

  /**
   * Check if import should be async based on entity count
   * FIX A#9: Uses configurable async import threshold
   */
  shouldUseAsyncImport(document: AlthistoryExport): boolean {
    // Asked before the document is checked: a section may be anything.
    const data = (document as { data?: Partial<ExportData> } | null)?.data;
    const lengthOf = (list: unknown): number => (Array.isArray(list) ? list.length : 0);
    const totalEntities =
      lengthOf(data?.events) +
      lengthOf(data?.arcs) +
      lengthOf(data?.causalRelationships) +
      lengthOf(data?.inferredPressures);
    return totalEntities > this.asyncImportThreshold;
  }

  /**
   * The graph an import goes into exists. Checked before anything reads it as
   * an empty one, or tries to write to it. 404 otherwise.
   */
  async requireTarget(options: Pick<ImportOptions, 'graphId' | 'mode'>): Promise<void> {
    if (options.mode === 'create-new' || !options.graphId) return;
    const graph = await this.graphRepository.findById(options.graphId);
    if (!graph || graph.status === 'deleted') {
      throw new NotFoundError(`Graph not found: ${options.graphId}`, 'Graph', options.graphId);
    }
  }

  /**
   * Execute the import asynchronously (for large imports)
   * FIX #7: Real progress tracking
   *
   * `done` settles when the job has ended and its end is recorded.
   */
  async executeImportAsync(
    importData: AlthistoryExport,
    options: ImportOptions
  ): Promise<{ jobId: string; done: Promise<void> }> {
    // What the file was said to do to the graph was said in the calendars it has now.
    const datesReadAt = options.graphId ? calendarMark(options.graphId) : undefined;
    await this.requireTarget(options);
    const metadata: ImportJobMetadata = {
      mode: options.mode,
      graphId: options.graphId,
      requestedBy: options.userId,
    };
    const job = await this.jobRepository.create({
      type: 'import',
      status: 'pending',
      metadata: metadata as unknown as Record<string, unknown>,
    });

    const state: ActiveImport = {
      cancel: false,
      stopped: new AbortController(),
      datesReadAt,
      tooLate: false,
      requestedBy: options.userId,
      done: Promise.resolve(),
    };
    this.activeImports.set(job.id, state);
    // In the background, and not under the request's budget, which would
    // cancel the import when the request's time ran out.
    state.done = detachedFromRequest(async () => {
      await new Promise((resolve) => setImmediate(resolve));
      try {
        await this.runImportJob(job, state, importData, options);
      } finally {
        this.activeImports.delete(job.id);
      }
    });

    return { jobId: job.id, done: state.done };
  }

  /**
   * Run an import job and record its end: the one place that does. An import
   * that wrote anything that counts is `completed`, whatever was asked of it
   * meanwhile; `cancelled` means nothing of it was kept. Never rejects.
   */
  private async runImportJob(
    job: AsyncJob,
    state: ActiveImport,
    importData: AlthistoryExport,
    options: ImportOptions
  ): Promise<void> {
    let result: ImportResult | undefined;
    let failure: unknown;
    try {
      if (!state.cancel) {
        job.start();
        job.progressMessage = 'Starting import...';
        await this.jobRepository.update(job);
      }
      result = await this.executeImportInternal(importData, options, job.id);
    } catch (error) {
      failure = error;
    }
    // Decided and marked in one step: a cancel asked for after this is refused, not lost.
    const stopped = state.cancel && !result?.success;
    state.tooLate = true;

    const metadata = importJobMetadata(job);
    delete metadata.planned;
    job.completedAt = new Date().toISOString();
    if (result?.success) {
      job.status = 'completed';
      job.result = result as unknown as AsyncJob['result'];
      job.progress = 100;
      job.progressMessage = 'Import completed';
    } else if (stopped && state.stoppedBecause === undefined) {
      job.status = 'cancelled';
      job.progressMessage = 'Import cancelled; nothing was imported';
    } else {
      job.status = 'failed';
      job.progress = 100;
      job.progressMessage = 'Import failed';
      if (stopped) {
        job.error = state.stoppedBecause;
      } else if (result) {
        // A refused import says why in the job's error, as a failed one
        // does; every reason is in `result.errors`.
        job.result = result as unknown as AsyncJob['result'];
        job.error = refusalSummary(result.errors);
      } else {
        job.error = failure instanceof Error ? failure.message : 'Unknown error';
      }
    }
    for (let attempt = 1; ; attempt++) {
      try {
        await this.jobRepository.update(job);
        return;
      } catch (error) {
        if (attempt < 3 && !this.isDestroyed) {
          await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
          continue;
        }
        this.logger.error('Could not record the end of an import job; the next start settles it', {
          jobId: job.id,
          status: job.status,
          error,
        });
        return;
      }
    }
  }

  /**
   * Ask an import to stop. Until its point of no return it stops at its next
   * step and leaves everything as it was; after it, the import finishes.
   */
  cancelImport(jobId: string, requestedBy?: string): ImportCancelRequest {
    const state = this.activeImports.get(jobId);
    if (!state || !isRequester(state.requestedBy, requestedBy)) return 'not-running';
    if (state.tooLate) return 'too-late';
    state.cancel = true;
    state.stopped.abort(new ImportStoppedError());
    return 'cancelling';
  }

  /**
   * Get import job status
   *
   * A job started by one caller is not visible to another: with `requestedBy`
   * set, a job recorded for a different requester answers as not found.
   */
  async getImportJob(jobId: string, requestedBy?: string): Promise<ImportJob | null> {
    const job = await this.jobRepository.findById(jobId);
    if (!job || job.type !== 'import') return null;
    if (!isRequester(importJobMetadata(job).requestedBy, requestedBy)) return null;
    const state = this.activeImports.get(jobId);
    // An end is answered once it is recorded and the import has let go of its graph.
    if (state && job.status !== 'pending' && job.status !== 'processing') await state.done;
    const at = job.status === 'processing' ? state?.at : undefined;
    return {
      id: job.id,
      status: job.status,
      progress: at?.progress ?? (job.progress || 0),
      progressMessage: at?.message ?? job.progressMessage,
      ...(at?.records ? { records: at.records } : {}),
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      completedAt: job.completedAt,
      result: job.result ? withWarningGroups(job.result as ImportResult) : undefined,
      error: job.error,
      cancellable: state !== undefined && !state.cancel && !state.tooLate,
      ...(state?.cancel && !state.tooLate ? { cancelling: true } : {}),
    };
  }

  /**
   * Execute the import atomically (synchronous version)
   */
  async executeImport(importData: AlthistoryExport, options: ImportOptions): Promise<ImportResult> {
    return this.executeImportInternal(importData, options);
  }

  /**
   * Helper to update job progress
   * FIX #7: Real progress tracking
   */
  private async updateJobProgress(jobId: string | undefined, progress: number, message: string): Promise<void> {
    if (!jobId) return;
    const state = this.activeImports.get(jobId);
    if (state) state.at = { ...(state.at?.message === message ? state.at : {}), progress, message };
    try {
      const job = await this.jobRepository.findById(jobId);
      if (job) {
        job.progress = progress;
        job.progressMessage = message;
        await this.jobRepository.update(job);
      }
    } catch (error) {
      this.logger.warn('Failed to update job progress', { jobId, error });
    }
  }

  /**
   * Report progress from inside a write, without waiting: each record to who
   * asks about the job, and every `PROGRESS_STEP` percent, between `from` and
   * `to`, to its file.
   */
  private progressReporter(
    jobId: string | undefined,
    from: number,
    to: number,
    message: string,
    counted = true
  ): (done: number, total: number) => void {
    let reported = from;
    return (done, total) => {
      const progress = Math.floor(from + ((to - from) * done) / Math.max(1, total));
      const state = jobId ? this.activeImports.get(jobId) : undefined;
      if (state) state.at = { progress, message, ...(counted ? { records: { done, total } } : {}) };
      if (progress < reported + PROGRESS_STEP) return;
      reported = progress;
      void this.updateJobProgress(jobId, progress, message);
    };
  }

  /** Stop here if the job was asked to (FIX B#6). Nothing it has written so far counts. */
  private stopIfAsked(jobId?: string): void {
    if (jobId && this.activeImports.get(jobId)?.cancel) throw new ImportStoppedError();
  }

  /**
   * The point of no return: stops here if the job was asked to, and otherwise
   * refuses every later cancel. What the job is about to do is on the disk
   * before it does it, so a start after a crash can tell whether it landed.
   */
  private async commitToEnd(jobId: string | undefined, planned: PlannedImportEnd): Promise<void> {
    if (!jobId) return;
    this.stopIfAsked(jobId);
    const state = this.activeImports.get(jobId);
    if (state) state.tooLate = true;
    const job = await this.jobRepository.findById(jobId);
    if (!job) return;
    try {
      importJobMetadata(job).planned = planned;
      job.progressMessage = 'Saving. It can no longer be cancelled.';
      if (state?.at) state.at = { progress: state.at.progress, message: job.progressMessage };
      await this.jobRepository.update(job);
    } catch (error) {
      // Nothing was recorded, so a stop is still honest.
      if (state) state.tooLate = false;
      throw error;
    }
  }

  /**
   * Internal import execution with optional job tracking
   * FIX #7: Real progress tracking
   * FIX B#6: Check cancellation flag during execution
   */
  /**
   * The document with its dates read as an import into `options.graphId`
   * (or a new graph) reads them, and the calendars it read them with. What
   * cannot be read is left as written, for validation to refuse.
   */
  async readDates(
    importData: AlthistoryExport,
    options: Pick<ImportOptions, 'graphId' | 'mode'>
  ): Promise<{ data: AlthistoryExport; calendar: WorldCalendarSet | undefined }> {
    const calendar = await this.targetCalendar(importData, options);
    return { data: readImportedDates(importData, calendar), calendar };
  }

  /** The calendars a document's dates are read with: the target graph's, or the document's for a new graph. */
  private async targetCalendar(
    importData: AlthistoryExport,
    options: Pick<ImportOptions, 'graphId' | 'mode'>
  ): Promise<WorldCalendarSet | undefined> {
    if (options.mode === 'create-new' || !options.graphId) return readableCalendar(importData.metadata?.calendar);
    try {
      return storedCalendarSet((await this.graphRepository.findById(options.graphId))?.calendar) ?? undefined;
    } catch {
      return undefined;
    }
  }

  private async executeImportInternal(
    importData: AlthistoryExport,
    options: ImportOptions,
    jobId?: string
  ): Promise<ImportResult> {
    // Into a graph that is there: the only write on it, from the state the
    // plan is made against to the live store it leaves, so no entity the
    // import relies on goes meanwhile.
    const run = () => this.executeImportNow(importData, options, jobId);
    if (!options.graphId || options.mode === 'create-new') return run();
    const { stopped, datesReadAt } = (jobId && this.activeImports.get(jobId)) || {};
    return withGraphWrite(options.graphId, run, { signal: stopped?.signal, datesReadAt });
  }

  private async executeImportNow(
    importData: AlthistoryExport,
    options: ImportOptions,
    jobId?: string
  ): Promise<ImportResult> {
    this.logger.info('Starting import execution', {
      mode: options.mode,
      graphId: options.graphId,
      jobId,
    });

    const emptyResult = (): ImportResult => ({
      success: false,
      graphId: options.graphId || '',
      graphVersion: 0,
      imported: { events: 0, arcs: 0, relationships: 0, pressures: 0 },
      created: { events: 0, arcs: 0, relationships: 0, pressures: 0 },
      updated: { events: 0, arcs: 0, relationships: 0, pressures: 0 },
      skipped: { events: 0, arcs: 0, relationships: 0, pressures: 0 },
      deleted: { events: 0, arcs: 0, relationships: 0, pressures: 0 },
      errors: [],
      warnings: [],
      jobId,
    });

    await this.requireTarget(options);
    let createdGraph: { id: string; name: string } | undefined;
    try {
      this.stopIfAsked(jobId);

      // Check the document, settle its conflicts and judge the graph the import
      // ends with (5-30% progress): the plan that is written below, and the one
      // the dry checks judge.
      const resolved = await this.resolveImport(importData, options, jobId);
      if (!resolved.ok) {
        return { ...emptyResult(), errors: resolved.errors, warnings: resolved.warnings };
      }
      const { plan, document } = resolved;
      const { created, updated } = plannedCounts(plan);
      this.stopIfAsked(jobId);

      let targetGraphId = options.graphId;
      await this.updateJobProgress(jobId, 30, 'Preparing graph...');
      if (options.mode === 'create-new' || !targetGraphId) {
        // Hidden (`copying`: not listed, not opened) until it is complete, so
        // an import that stops, fails or is killed never leaves a part of a
        // graph on show; the next start removes one a killed server left.
        const newGraph = await this.graphRepository.create({
          name: document.metadata.graphName,
          description: document.metadata.description,
          // What does not check out in a calendar is dropped rather than
          // failing the import (see `storedCalendarSet`); a set whose dates
          // would not read back (the rules every new calendar meets) is left
          // out whole: the graph would take text it then misreads.
          calendar: readableCalendar(document.metadata.calendar),
          status: 'copying',
        });
        targetGraphId = newGraph.id;
        createdGraph = { id: newGraph.id, name: newGraph.name };
        const job = jobId ? await this.jobRepository.findById(jobId) : null;
        if (job) importJobMetadata(job).newGraphId = newGraph.id;
        this.logger.info('Created new graph for import', { graphId: targetGraphId });
      }

      this.stopIfAsked(jobId);
      await this.updateJobProgress(jobId, 35, 'Applying import...');
      const resultOf = (applied: AppliedImport): ImportResult => ({
        ...emptyResult(),
        success: true,
        graphId: targetGraphId!,
        graphVersion: applied.graphVersion,
        imported: applied.imported,
        created,
        updated,
        skipped: applied.skipped,
        deleted: applied.deleted,
        warnings: [...resolved.warnings, ...(applied.warning ? [applied.warning] : [])],
      });
      // The live store is saved once, when the import's writes are done, not
      // after each entity (#56): before the job is answered either way.
      const applied = await deferLiveStoreSaves(() =>
        this.applyImportWithRollback(
          targetGraphId!,
          plan,
          document,
          options,
          resultOf,
          createdGraph !== undefined,
          jobId
        )
      );
      const result = resultOf(applied);

      if (createdGraph) {
        await this.commitToEnd(jobId, { graphId: createdGraph.id, result });
        if (!(await this.graphRepository.activate(createdGraph.id))) {
          throw new Error('The new graph could not be made usable: it is gone');
        }
        const created = createdGraph;
        createdGraph = undefined;
        try {
          this.onGraphCreated?.(created);
        } catch (error) {
          this.logger.warn('Could not announce an imported graph', { graphId: created.id, error });
        }
      }

      this.logger.info('Import completed successfully', {
        graphId: targetGraphId,
        imported: result.imported,
        skipped: result.skipped,
        deleted: result.deleted,
      });
      return result;
    } catch (error) {
      if (createdGraph) await this.discardNewGraph(createdGraph.id);
      if (error instanceof ImportStoppedError) {
        this.logger.info('Import stopped; nothing of it was kept', { jobId });
        return { ...emptyResult(), errors: [{ path: '$', message: 'Import cancelled', code: 'INVALID_FORMAT' }] };
      }
      // A graph that refuses writes (its repair failed) answers 503, not a bad-format report.
      rethrowPassThrough(error);
      this.logger.error('Import failed', error);
      return {
        ...emptyResult(),
        errors: [
          {
            path: '$',
            message: error instanceof Error ? error.message : 'Unknown error during import',
            code: 'INVALID_FORMAT',
          },
        ],
      };
    }
  }

  /**
   * Remove a graph this import made, and its live data. What cannot be removed
   * stays hidden, and the next start removes it.
   */
  private async discardNewGraph(graphId: string): Promise<void> {
    for (const remove of [() => this.clearLiveStore?.(graphId), () => this.graphRepository.hardDelete(graphId)]) {
      try {
        await remove();
      } catch (error) {
        this.logger.warn('Could not remove all of a graph whose import did not finish; the next start removes it', {
          graphId,
          error,
        });
      }
    }
  }

  /**
   * Apply the import to the graph with rollback support
   * FIX #6: Complete provenance recording
   * FIX #9: Process crossGraphRefs
   * FIX B#26, B#29: Preserve original metadata and timestamps
   */
  private async applyImportWithRollback(
    graphId: string,
    plan: ImportPlan,
    importData: AlthistoryExport,
    options: ImportOptions,
    resultOf: (applied: AppliedImport) => ImportResult,
    isNewGraph: boolean,
    jobId?: string
  ): Promise<AppliedImport> {
    // What is written is the plan, and only the plan: its ids, its dates and
    // its links' ends. Nothing here decides again what an entity becomes.
    const mode = plan.mode;
    const exportData = importData.data;
    const imported: EntityCounts = { events: 0, arcs: 0, relationships: 0, pressures: 0 };
    const skipped: EntityCounts = { events: 0, arcs: 0, relationships: 0, pressures: 0 };
    const deleted: EntityCounts = { events: 0, arcs: 0, relationships: 0, pressures: 0 };

    // FIX #6: Build complete provenance data
    const importTimestamp = new Date().toISOString();
    const provenanceData = {
      imported: true,
      importedAt: importTimestamp,
      sourceGraphId: importData.metadata.graphId,
      sourceGraphVersion: importData.metadata.graphVersion,
      importMode: mode,
      importJobId: jobId,
      importedBy: options.userId,
    };

    // Prepare entities for import
    const eventsToImport: Array<{ id: string; data: ExportedEvent }> = [];
    const arcsToImport: Array<{ id: string; data: ExportedArc }> = [];
    // Relationships carry no `metadata` field in the export format; the
    // optional metadata here is where the commit payload keeps the stored
    // cross-graph references (hoisted back out on export).
    const relationshipsToImport: Array<{
      id: string;
      data: ExportedRelationship & { metadata?: Record<string, unknown> };
    }> = [];
    const pressuresToImport: Array<{ id: string; data: ExportedPressure }> = [];

    // Cross-graph references (Req 4.4). The export format carries them in
    // `data.crossGraphRefs`, keyed to the local entity by `localEntityId` +
    // `localEntityType`. They must be re-attached to the entity they describe,
    // or the next export drops them: gap M1, where this map was built and then
    // never read. Lookups use the *exported* id, before a rename gives the
    // entity a new one, because that is the id the reference names.
    const refsByLocalEntity = new Map<string, CrossGraphRef[]>();
    for (const ref of exportData.crossGraphRefs || []) {
      const key = `${ref.localEntityType}:${ref.localEntityId}`;
      const existing = refsByLocalEntity.get(key);
      if (existing) {
        existing.push(ref);
      } else {
        refsByLocalEntity.set(key, [ref]);
      }
    }

    /**
     * The stored form of a reference: everything except the local side, which
     * the containing entity already supplies. `embeddedEntity` is deliberately
     * not stored -- it is a convenience copy of data the referenced graph owns,
     * so keeping it here would duplicate that data and let it go stale.
     */
    type StoredCrossGraphRef = Omit<CrossGraphRef, 'localEntityId' | 'localEntityType' | 'embeddedEntity'>;
    const storedCrossRefsFor = (
      localEntityType: CrossGraphRef['localEntityType'],
      originalId: string
    ): StoredCrossGraphRef[] | undefined => {
      const refs = refsByLocalEntity.get(`${localEntityType}:${originalId}`);
      if (!refs || refs.length === 0) return undefined;
      return refs.map((ref) => ({
        referencedGraphId: ref.referencedGraphId,
        referencedEntityId: ref.referencedEntityId,
        referencedEntityType: ref.referencedEntityType,
      }));
    };

    // The arc an event's metadata names (`arcId`, and the older `arc_ids`),
    // as the plan ends it: an event in a renamed arc follows it to the copy
    // (left naming the old id, the copy of an event sat in the *original* arc).
    const remappedArcMembership = (metadata: Record<string, unknown>): Record<string, unknown> => {
      const remapped: Record<string, unknown> = {};
      if (typeof metadata.arcId === 'string') remapped.arcId = plan.finalId('arc', metadata.arcId);
      if (Array.isArray(metadata.arc_ids)) {
        remapped.arc_ids = metadata.arc_ids.map((id) => (typeof id === 'string' ? plan.finalId('arc', id) : id));
      }
      return remapped;
    };

    // Process events
    for (const event of plan.events) {
      if (event.action === 'skip') {
        skipped.events++;
        continue;
      }
      const newId = event.id;
      const sanitizedEvent = this.sanitizeObject(event.data);

      // FIX B#26, B#29: Preserve original metadata and created_at
      const originalMetadata = sanitizedEvent.metadata || {};
      const originalCreatedAt = (originalMetadata as Record<string, unknown>).created_at;
      const storedCrossRefs = storedCrossRefsFor('event', event.originalId);

      eventsToImport.push({
        id: newId,
        data: {
          ...sanitizedEvent,
          id: newId,
          metadata: {
            ...originalMetadata,
            ...remappedArcMembership(originalMetadata as Record<string, unknown>),
            ...provenanceData,
            originalId: event.originalId !== newId ? event.originalId : undefined,
            // FIX B#29: Preserve original created_at if it exists
            ...(originalCreatedAt ? { originalCreatedAt } : {}),
            ...(storedCrossRefs ? { crossGraphRefs: storedCrossRefs } : {}),
          },
        },
      });
      imported.events++;
    }

    // Process arcs, with the parent each names as the plan ends it
    for (const arc of plan.arcs) {
      if (arc.action === 'skip') {
        skipped.arcs++;
        continue;
      }
      const newId = arc.id;
      const sanitizedArc = this.sanitizeObject(arc.data);
      const parentId = arc.data.parent_arc_id ? plan.finalId('arc', arc.data.parent_arc_id) : null;

      // FIX B#26: Preserve original metadata -- except the parent it records,
      // which is the parent the plan ends it with, always. The live store (and
      // the app) read an arc's parent from `metadata.parentArcId`: left as the
      // document gave it (a stale one, or the original's id on a renamed
      // copy), the live store drew the arc under another parent than the
      // head's `parent_arc_id` (the CLI writes the same).
      const { parentArcId: _givenParent, ...originalMetadata } = (sanitizedArc.metadata || {}) as Record<
        string,
        unknown
      >;
      const storedCrossRefs = storedCrossRefsFor('arc', arc.originalId);
      const remappedParent = parentId ? { parentArcId: parentId } : {};

      arcsToImport.push({
        id: newId,
        data: {
          ...sanitizedArc,
          id: newId,
          parent_arc_id: parentId,
          metadata: {
            ...originalMetadata,
            ...remappedParent,
            ...provenanceData,
            originalId: arc.originalId !== newId ? arc.originalId : undefined,
            ...(storedCrossRefs ? { crossGraphRefs: storedCrossRefs } : {}),
          },
        },
      });
      imported.arcs++;
    }

    // Process relationships: each joins the ends the plan gives it (a renamed
    // event's copy; an event of another graph stays that graph's).
    for (const link of plan.links) {
      if (link.action === 'skip') {
        skipped.relationships++;
        continue;
      }
      const newId = link.id;
      const sanitizedRel = this.sanitizeObject(link.data);
      // Not of the format, but a document may give a link metadata: kept, as an event's is.
      const { metadata: given } = sanitizedRel as { metadata?: unknown };
      const originalMetadata = given && typeof given === 'object' && !Array.isArray(given) ? given : {};
      const storedCrossRefs = storedCrossRefsFor('relationship', link.originalId);

      relationshipsToImport.push({
        id: newId,
        data: {
          ...sanitizedRel,
          id: newId,
          // A link exported without evidence is kept, marked with a placeholder.
          evidence: importedEvidence(sanitizedRel.evidence).evidence,
          cause_event_id: link.cause,
          effect_event_id: link.effect,
          // An end in another graph (the plan has dropped an id that names the target graph).
          causeGraphId: link.data.causeGraphId,
          effectGraphId: link.data.effectGraphId,
          ...(storedCrossRefs ? { metadata: { ...originalMetadata, crossGraphRefs: storedCrossRefs } } : {}),
        },
      });
      imported.relationships++;
    }

    // Process pressures, updating event and arc references
    for (const pressure of plan.pressures) {
      if (pressure.action === 'skip') {
        skipped.pressures++;
        continue;
      }
      const newId = pressure.id;
      const sanitizedPressure = this.sanitizeObject(pressure.data);
      pressuresToImport.push({
        id: newId,
        data: {
          ...sanitizedPressure,
          id: newId,
          evidence_event_ids: (pressure.data.evidence_event_ids || []).map((id) => plan.finalId('event', id)),
          affected_arc_ids: (pressure.data.affected_arc_ids || []).map((id) => plan.finalId('arc', id)),
        },
      });
      imported.pressures++;
    }

    // `replace`: what the graph holds that the document does not name goes.
    const entitiesToDelete = plan.deletes;
    deleted.events = entitiesToDelete.events.length;
    deleted.arcs = entitiesToDelete.arcs.length;
    deleted.relationships = entitiesToDelete.relationships.length;
    deleted.pressures = entitiesToDelete.pressures.length;

    // Commit the changes atomically through the graph repository
    const changes: EntityChanges = {
      added: [],
      modified: [],
      deleted: [],
    };

    // Add all entities as new
    eventsToImport.forEach(({ id, data }) => {
      changes.added.push({
        type: 'event',
        id,
        data: {
          id,
          description: data.description,
          actor: data.actor,
          target: data.target,
          timestamp: data.timestamp,
          // Provenance reference, exported alongside the entity (see
          // ExportService.convertToExportFormat). Only a string survives;
          // `validateEvents` warns about anything else.
          ...(typeof data.sourceRef === 'string' && data.sourceRef !== '' ? { sourceRef: data.sourceRef } : {}),
          metadata: data.metadata,
        },
      });
    });

    arcsToImport.forEach(({ id, data }) => {
      changes.added.push({
        type: 'arc',
        id,
        data: {
          id,
          name: data.name,
          description: data.description,
          start_time: data.start_time,
          end_time: data.end_time,
          level: data.level,
          parent_arc_id: data.parent_arc_id,
          ...(typeof data.sourceRef === 'string' && data.sourceRef !== '' ? { sourceRef: data.sourceRef } : {}),
          metadata: data.metadata,
        },
      });
    });
    // The graph's arcs under one the plan moves follow it, one level apart, as
    // an arc route (and the CLI's import) moves a subtree: each as the graph
    // holds it, at its new level.
    for (const arc of plan.relevelled) changes.added.push({ type: 'arc', id: arc.id, data: { ...arc } });

    relationshipsToImport.forEach(({ id, data }) => {
      changes.added.push({
        type: 'relationship',
        id,
        data: {
          id,
          cause_event_id: data.cause_event_id,
          effect_event_id: data.effect_event_id,
          weight: data.weight,
          evidence: data.evidence,
          confidence: data.confidence,
          relationship_type: data.relationship_type,
          // A relationship's cross-graph endpoints are part of the exported
          // relationship. Dropping them here left an imported remote cause
          // recorded as a local event id that does not exist.
          ...(data.causeGraphId ? { causeGraphId: data.causeGraphId } : {}),
          ...(data.effectGraphId ? { effectGraphId: data.effectGraphId } : {}),
          ...(typeof data.sourceRef === 'string' && data.sourceRef !== '' ? { sourceRef: data.sourceRef } : {}),
          // Kept so an imported cross-graph reference survives to the next
          // export (see `storedCrossRefsFor` above). Absent otherwise.
          ...(data.metadata ? { metadata: data.metadata } : {}),
        },
      });
    });

    pressuresToImport.forEach(({ id, data }) => {
      changes.added.push({
        type: 'pressure',
        id,
        data: {
          id,
          description: data.description,
          confidence_score: data.confidence_score,
          pressure_type: data.pressure_type,
          evidence_event_ids: data.evidence_event_ids,
          affected_arc_ids: data.affected_arc_ids,
        },
      });
    });

    // Add deletes for replace mode
    entitiesToDelete.events.forEach((id) => {
      changes.deleted.push({ type: 'event', id });
    });
    entitiesToDelete.arcs.forEach((id) => {
      changes.deleted.push({ type: 'arc', id });
    });
    entitiesToDelete.relationships.forEach((id) => {
      changes.deleted.push({ type: 'relationship', id });
    });
    entitiesToDelete.pressures.forEach((id) => {
      changes.deleted.push({ type: 'pressure', id });
    });

    // Commit version with all changes - this is atomic
    // If it fails, no partial changes are applied
    let versionRef: VersionRef;
    // Nearly all of an import's time is here: each record is a file, on the disk before the next.
    const writing = this.progressReporter(jobId, 35, 90, 'Applying import...');
    const control: CommitControl = {
      onProgress: (done, total) => {
        this.stopIfAsked(jobId);
        writing(done, total);
      },
      // A new graph is still hidden: it counts, and can no longer be
      // cancelled, once it is made usable. An existing one is changed by the version.
      beforeRecord: async ({ version, treeHash }) => {
        if (isNewGraph) return this.stopIfAsked(jobId);
        const applied = { graphVersion: version, imported, skipped, deleted };
        await this.commitToEnd(jobId, { graphId, version, treeHash, result: resultOf(applied) });
      },
    };
    try {
      versionRef = await this.graphRepository.commitChanges(
        graphId,
        changes,
        'import',
        `Imported ${imported.events} events, ${imported.arcs} arcs, ${imported.relationships} relationships` +
          (deleted.events + deleted.arcs + deleted.relationships + deleted.pressures > 0
            ? ` (deleted ${deleted.events + deleted.arcs + deleted.relationships + deleted.pressures} entities)`
            : ''),
        undefined,
        undefined,
        undefined,
        control
      );
    } catch (error) {
      // Rollback is automatic - commit failed so no changes were applied
      if (!(error instanceof ImportStoppedError)) {
        this.logger.error('Import commit failed - changes rolled back', error);
      }
      throw error;
    }
    const applied: AppliedImport = { graphVersion: versionRef.version, imported, skipped, deleted };

    // The import wrote the version tree only; bring the live store (what the
    // entity routes and the UI read) up to the new head.
    if (isNewGraph) {
      // The records are all in: their count does not start again.
      const building = this.progressReporter(jobId, 90, 98, 'Building the new graph...', false);
      await this.onHeadReplaced?.(graphId, 'import', {
        onProgress: (done, total) => {
          this.stopIfAsked(jobId);
          building(done, total);
        },
        yieldToOthers: true,
      });
      return applied;
    }
    // The commit has landed, so a failure here is not a rolled-back import: it
    // is said beside the result, not instead of it.
    try {
      await this.onHeadReplaced?.(graphId, 'import');
    } catch (error) {
      this.logger.error('An import was saved, but the live store could not be rebuilt from it', { graphId, error });
      applied.warning = {
        path: '$',
        code: 'LIVE_STORE_NOT_REBUILT',
        message:
          `The import was saved as version ${versionRef.version}, but the graph could not be rebuilt from it ` +
          `(${error instanceof Error ? error.message : String(error)}). Restarting the server finishes it.`,
      };
    }
    return applied;
  }
}

/** What an import wrote. */
interface AppliedImport {
  graphVersion: number;
  imported: EntityCounts;
  skipped: EntityCounts;
  deleted: EntityCounts;
  warning?: ImportWarning;
}

/**
 * A time as the import stores it: ISO 8601 in any spelling the validation
 * took ("1870-02-14 09:30", "+05", a decimal comma) as toISOString's, which
 * the live store, exports and every later reader read as the same instant.
 * Other text (only an old, hand-made document holds it) is kept as it was.
 */
/**
 * The document with each event's and arc's dates as the instants they name,
 * and a month's or a year's precision (and calendar) recorded on an event
 * whose metadata does not already state one (an export's does).
 */
function readImportedDates(data: AlthistoryExport, calendar: WorldCalendarSet | undefined): AlthistoryExport {
  data = withSplitLinkIds(data);
  const time = (value: unknown, edge: 'start' | 'end') =>
    typeof value === 'string' ? readImportedTime(value, calendar, edge) : null;
  const events = Array.isArray(data.data?.events)
    ? data.data.events.map((event) => {
        if (!event || typeof event !== 'object') return event;
        const read = time(event.timestamp, 'start');
        if (!read) return event;
        const metadata = importedMetadata(event.metadata, read);
        return {
          ...event,
          timestamp: read.iso,
          ...(event.metadata !== undefined || Object.keys(metadata).length > 0 ? { metadata } : {}),
        };
      })
    : data.data?.events;
  const arcs = Array.isArray(data.data?.arcs)
    ? data.data.arcs.map((arc) =>
        !arc || typeof arc !== 'object'
          ? arc
          : {
              ...arc,
              start_time: time(arc.start_time, 'start')?.iso ?? arc.start_time,
              end_time: time(arc.end_time, 'end')?.iso ?? arc.end_time,
            }
      )
    : data.data?.arcs;
  return { ...data, data: { ...data.data, events, arcs } };
}

/**
 * The document's pressures, for a graph with other calendars than its own: the
 * detection's sentence names the time of its events, so it is said in the
 * graph's. Otherwise nobody could tell its dates from a person's words there,
 * and a file from before a change of calendar would differ in it. `held` are
 * the graph's own events: a merge's pressure may rest on those.
 */
function withPressuresIn(
  calendar: WorldCalendarSet | undefined,
  document: AlthistoryExport,
  held: readonly object[]
): AlthistoryExport {
  const { data, metadata } = document;
  const own = readableCalendar(metadata?.calendar);
  const pressures: unknown = data?.inferredPressures;
  if (!Array.isArray(pressures) || pressures.length === 0 || sameCalendarSet(own ?? null, calendar ?? null)) {
    return document;
  }
  const dated = new Map(
    [...(held as ExportedEvent[]), ...(data.events ?? [])]
      .filter((event) => event && !Number.isNaN(toInstant(event.timestamp).getTime()))
      .map((event) => [event.id, event])
  );
  const inferredPressures = (pressures as ExportedPressure[]).map((pressure) => {
    const { description, pressure_type: type, evidence_event_ids: named } = pressure ?? {};
    if (typeof description !== 'string' || !isPressureType(type) || !Array.isArray(named)) return pressure;
    const rests = named.flatMap((id) => dated.get(id) ?? []);
    if (rests.length === 0) return pressure;
    return { ...pressure, description: currentDescription(description, type, rests, calendar, own) };
  });
  return { ...document, data: { ...data, inferredPressures } };
}

/**
 * What is said of a document whose calendars are not those of the graph it
 * goes into (the `CALENDAR_MISMATCH` warning), or null when nothing is: they
 * are the same, neither has any, the document has no dates, or it has no
 * calendars and writes every date in the graph's own notation.
 */
function calendarMismatch(
  own: WorldCalendarSet | null,
  target: WorldCalendarSet | null,
  data: { events?: unknown; arcs?: unknown }
): string | null {
  const records = (value: unknown): Array<Record<string, unknown>> =>
    (Array.isArray(value) ? value : []).filter((entity) => typeof entity === 'object' && entity !== null);
  const dates = [
    ...records(data.events).map((event) => event.timestamp),
    ...records(data.arcs).flatMap((arc) => [arc.start_time, arc.end_time]),
  ].filter((value): value is string => typeof value === 'string');
  if (dates.length === 0) return null;
  if (own) {
    if (sameCalendarSet(own, target)) return null;
    return target
      ? "The document's dates are in its own world calendars, which the target graph does not keep: they will be shown in the graph's calendars instead."
      : "The document's dates are in its own world calendars, and the target graph has none: they will be shown as Gregorian dates. Import into a new graph to keep the calendars.";
  }
  if (!target) return null;
  if (dates.every((date) => parseWorldText(target, date).ok)) return null;
  const name = target.calendars.find((calendar) => calendar.id === target.primary)?.name;
  return `The document has no world calendar, so its dates are Gregorian, and the target graph keeps ${name ? `“${name}”` : 'world calendars'}: they will be shown as dates of that world. Import into a new graph to keep them as they are.`;
}

/** An imported calendar as a new graph stores it: what still checks out, if its dates read back. */
function readableCalendar(value: unknown) {
  return adoptableCalendarSet(value) ?? undefined;
}

/**
 * The relationships of `data` with every id that an earlier relationship
 * already has made fresh.
 *
 * Cloud mode named a link `cause->effect` before links had ids of their own, so
 * an export made then can hold two links between one pair under one id. The
 * first keeps the id; each later one becomes `<id>~2`, `<id>~3`, ... (skipping
 * any name the document already uses), so validation and the import read the
 * same document and an old export still imports. The rename is deterministic.
 */
/**
 * The document as it is checked when it goes into `graphId`: a link that names
 * that graph for an end names the graph it lands in, so it is checked exactly
 * as a link that names none (its events must be in the document, and its
 * cause must not come after its effect). What is written is not changed.
 */
/**
 * The document with each arc's parent as the importers read it: its
 * `parent_arc_id` when that names one, and otherwise (absent, null or empty)
 * the `parentArcId` its metadata records (as the CLI, MCP and the generator
 * record it). When both name one and they differ, the field wins. Both
 * importers check and write that parent, and record it in the metadata too,
 * so the head's field and the live store's metadata agree.
 */
export function withRecordedParents<T>(document: T): T {
  const data = (document as { data?: unknown } | null)?.data as { arcs?: unknown } | undefined;
  const arcs = data?.arcs;
  if (!Array.isArray(arcs)) return document;
  const recorded = (arc: unknown): string | undefined => {
    if (!arc || typeof arc !== 'object') return undefined;
    const { parent_arc_id: field, metadata } = arc as { parent_arc_id?: unknown; metadata?: unknown };
    // The field wins whenever it names a parent; the metadata counts only when
    // it is absent, null or empty, as the export reads an arc's parent
    // (`ExportService.parentArcIdOf`), so a round trip keeps it. A field of
    // another type is left as it is, for the format check to refuse.
    if (field !== undefined && field !== null && field !== '') return undefined;
    const parent =
      metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>).parentArcId : undefined;
    return typeof parent === 'string' && parent !== '' ? parent : undefined;
  };
  if (!arcs.some((arc) => recorded(arc) !== undefined)) return document;
  const read = arcs.map((arc) => {
    const parent = recorded(arc);
    return parent === undefined ? arc : { ...(arc as object), parent_arc_id: parent };
  });
  return { ...(document as object), data: { ...(data as object), arcs: read } } as T;
}

export function withoutOwnGraphIds<T>(document: T, graphId: string | undefined): T {
  const data = (document as { data?: unknown } | null)?.data as { causalRelationships?: unknown } | undefined;
  const links = data?.causalRelationships;
  if (!graphId || !Array.isArray(links)) return document;
  const own = (link: unknown): boolean =>
    !!link &&
    typeof link === 'object' &&
    ((link as ExportedRelationship).causeGraphId === graphId ||
      (link as ExportedRelationship).effectGraphId === graphId);
  if (!links.some(own)) return document;
  const local = links.map((link) => {
    if (!own(link)) return link;
    const copy = { ...(link as ExportedRelationship) };
    if (copy.causeGraphId === graphId) delete copy.causeGraphId;
    if (copy.effectGraphId === graphId) delete copy.effectGraphId;
    return copy;
  });
  return { ...(document as object), data: { ...data, causalRelationships: local } } as T;
}

export function splitDuplicateLinkIds(data: ExportData): {
  data: ExportData;
  renamed: Array<{ index: number; from: string; to: string }>;
} {
  const links = data?.causalRelationships;
  if (!Array.isArray(links)) return { data, renamed: [] };
  const used = new Set<string>();
  for (const link of links) if (link && typeof link.id === 'string') used.add(link.id);
  const seen = new Set<string>();
  const renamed: Array<{ index: number; from: string; to: string }> = [];
  const next = links.map((link, index) => {
    if (!link || typeof link.id !== 'string' || link.id === '') return link;
    if (!seen.has(link.id)) {
      seen.add(link.id);
      return link;
    }
    let n = 2;
    while (used.has(`${link.id}~${n}`)) n += 1;
    const to = `${link.id}~${n}`;
    used.add(to);
    seen.add(to);
    renamed.push({ index, from: link.id, to });
    return { ...link, id: to };
  });
  return renamed.length === 0 ? { data, renamed } : { data: { ...data, causalRelationships: next }, renamed };
}

function withSplitLinkIds(document: AlthistoryExport): AlthistoryExport {
  if (!document?.data) return document;
  const split = splitDuplicateLinkIds(document.data);
  return split.renamed.length === 0 ? document : { ...document, data: split.data };
}
