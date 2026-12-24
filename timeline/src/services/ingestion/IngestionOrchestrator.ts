/**
 * Ingestion orchestrator (spec Req 7.5-7.6, 8.5, 9.5).
 *
 * Runs a request through one interchangeable {@link Extractor}, validates the
 * result, holds it for review, and on approval converts the selected (and
 * edited) entities into an {@link AlthistoryExport} that is handed to the
 * existing `ImportService`. This is the only route from ingestion into a graph;
 * no entity is created here directly.
 *
 * Jobs are owned. `ingest` records the id of the API key that created the job,
 * and every read or mutation of the job requires that id: a preview holds the
 * caller's pasted text, so an ingestion job is private to the key that made it.
 * A request naming another key's job is answered as "not found" (the route maps
 * {@link IngestionJobNotFoundError} to 404) rather than "forbidden", so job ids
 * cannot be probed for existence. A job created without an owner -- only
 * possible when the orchestrator is driven directly, as tests do -- has no
 * ownership restriction; the route always passes one.
 *
 * `approve` refuses a job that is not in `review` status, so an approved job
 * cannot be imported twice.
 */

import { type WorldCalendarSet, parseIsoInstant, readWorldTimestamp, toAxisTime } from '@althistory/calendar';
import * as fs from 'fs';
import * as path from 'path';
import { createLogger } from '../../utils/logger';
import { exportVersionOf } from '../../utils/exportVersion';
import * as crypto from 'crypto';
import { AppError, ValidationError } from '../../utils/errors';
import {
  AlthistoryExport,
  DataSource,
  ExportProvenance,
  ExportedArc,
  ExportedEvent,
  ExportedRelationship,
} from '../ExportService';
import { ConflictResolution, ImportMode, ImportOptions, ImportResult } from '../ImportService';
import { newTempId } from './ids';
import { overTextLimits } from '../../utils/inputLimits';
import { arcSpanProblem, isArcLevel } from '../../models/Arc';
import {
  ExtractedArc,
  ExtractedEvent,
  ExtractionContext,
  ExtractionResult,
  Extractor,
  IngestionPreview,
  IngestionRequest,
  TextExtractionInput,
  ValidationIssue,
  WikidataExtractionInput,
  WikipediaExtractionInput,
} from './types';

/**
 * The slice of `ImportService` the orchestrator uses. Declared structurally so
 * tests can pass a fake and so the orchestrator does not depend on the concrete
 * class's constructor.
 */
export interface ImportExecutor {
  initialize(): Promise<void>;
  executeImport(data: AlthistoryExport, options: ImportOptions): Promise<ImportResult>;
  destroy?(): Promise<void>;
}

const logger = createLogger('IngestionOrchestrator');

/** Editable fields, spanning both event and arc shapes. */
export type ExtractedEdit = Partial<ExtractedEvent> & Partial<ExtractedArc>;

export interface IngestionJob {
  id: string;
  source: ExtractionResultSource;
  status: 'extracting' | 'review' | 'imported' | 'failed';
  progress?: number;
  createdAt: string;
  updatedAt: string;
  extraction: ExtractionResult;
  validationIssues: ValidationIssue[];
  importResult?: ImportResult;
  /**
   * Id of the API key that created the job. Absent only when the orchestrator
   * was driven directly without an owner; the ingest routes always set it.
   */
  ownerKeyId?: string;
  /** The graph's world calendars the text was read with, so a reviewer's dates are read with them too. */
  calendar?: WorldCalendarSet;
}

type ExtractionResultSource = 'wikipedia' | 'wikidata' | 'text' | 'llm';

export interface IngestionJobStore {
  set(job: IngestionJob): void;
  get(id: string): IngestionJob | undefined;
  delete(id: string): boolean;
}

/** Bounded in-memory store. Evicted oldest-first once `maxJobs` is reached. */
export class InMemoryIngestionJobStore implements IngestionJobStore {
  private readonly jobs = new Map<string, IngestionJob>();

  constructor(private readonly maxJobs: number = 200) {}

  set(job: IngestionJob): void {
    this.jobs.delete(job.id);
    this.jobs.set(job.id, job);
    while (this.jobs.size > this.maxJobs) {
      const oldest = this.jobs.keys().next().value;
      if (oldest === undefined) break;
      this.jobs.delete(oldest);
    }
  }

  get(id: string): IngestionJob | undefined {
    return this.jobs.get(id);
  }

  delete(id: string): boolean {
    return this.jobs.delete(id);
  }
}

/**
 * The in-memory store, kept in a file, so a review survives a restart. A job
 * older than a week is dropped. The file holds pasted text, so it lives in the
 * data directory with the graphs.
 */
export class FileIngestionJobStore extends InMemoryIngestionJobStore {
  private readonly all = new Map<string, IngestionJob>();

  constructor(
    private readonly file: string,
    maxJobs: number = 200,
    now: () => Date = () => new Date()
  ) {
    super(maxJobs);
    for (const job of readJobs(file)) {
      // An extraction cut off by the restart is never finished.
      const stale = now().getTime() - Date.parse(job.updatedAt) > JOB_LIFETIME_MS;
      if (stale || job.status === 'extracting') continue;
      super.set(job);
      this.all.set(job.id, job);
    }
  }

  override set(job: IngestionJob): void {
    super.set(job);
    this.all.delete(job.id);
    this.all.set(job.id, job);
    for (const id of this.all.keys()) if (!super.get(id)) this.all.delete(id);
    this.save();
  }

  override delete(id: string): boolean {
    this.all.delete(id);
    const deleted = super.delete(id);
    if (deleted) this.save();
    return deleted;
  }

  /** Whole or not at all. A write that fails leaves the job in memory, as before. */
  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const temporary = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify([...this.all.values()]), { mode: 0o600 });
      fs.renameSync(temporary, this.file);
    } catch (error) {
      logger.warn('Ingestion reviews could not be saved; they will not survive a restart', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

const JOB_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

function readJobs(file: string): IngestionJob[] {
  try {
    const stored: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(stored) ? (stored as IngestionJob[]) : [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn('Saved ingestion reviews could not be read', { file });
    }
    return [];
  }
}

export class IngestionJobNotFoundError extends Error {
  constructor(id: string) {
    super(`Ingestion job not found: ${id}`);
    this.name = 'IngestionJobNotFoundError';
  }
}

/**
 * Raised when an operation is not valid for a job's current status (an approve
 * of a job that was already approved or has failed). Carries 409 so the route
 * needs no special case: it is an `AppError`, and the shared error handler maps
 * it to Conflict.
 */
export class IngestionJobStateError extends AppError {
  readonly statusCode = 409;
  readonly isOperational = true;

  constructor(message: string) {
    super(message);
  }
}

export class IngestionValidationError extends Error {
  readonly issues: ValidationIssue[];

  constructor(issues: ValidationIssue[]) {
    super(`Extraction has ${issues.length} validation error(s) for the selected entities`);
    this.name = 'IngestionValidationError';
    this.issues = issues;
  }
}

export interface ApproveIngestionRequest {
  approvedEventIds?: string[];
  approvedArcIds?: string[];
  approvedRelationshipIds?: string[];
  edits?: Record<string, ExtractedEdit>;
  targetGraphId?: string;
  mode?: ImportMode;
  conflictResolution?: ConflictResolution;
  userId?: string;
}

export interface IngestionOrchestratorDeps {
  extractors: {
    wikipedia: Extractor<WikipediaExtractionInput>;
    wikidata: Extractor<WikidataExtractionInput>;
    text: Extractor<TextExtractionInput>;
  };
  importExecutor: ImportExecutor;
  jobStore?: IngestionJobStore;
  /** The events a graph already holds, so an approval can say which it repeats. */
  existingEvents?: (graphId: string) => Promise<Array<{ description: string; timestamp: string | Date }>>;
  now?: () => Date;
  idFactory?: () => string;
}

export class IngestionOrchestrator {
  private readonly extractors: IngestionOrchestratorDeps['extractors'];
  private readonly importExecutor: ImportExecutor;
  private readonly jobStore: IngestionJobStore;
  private readonly existingEvents: IngestionOrchestratorDeps['existingEvents'];
  private readonly now: () => Date;
  private readonly idFactory: () => string;
  private initPromise: Promise<void> | null = null;

  constructor(deps: IngestionOrchestratorDeps) {
    this.extractors = deps.extractors;
    this.importExecutor = deps.importExecutor;
    this.jobStore = deps.jobStore ?? new InMemoryIngestionJobStore();
    this.existingEvents = deps.existingEvents;
    this.now = deps.now ?? (() => new Date());
    this.idFactory = deps.idFactory ?? (() => newTempId('ingest'));
  }

  private ensureInitialized(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.importExecutor.initialize();
    }
    return this.initPromise;
  }

  /** Extract, validate and store a result for review. */
  async ingest(request: IngestionRequest, context?: ExtractionContext, ownerKeyId?: string): Promise<IngestionPreview> {
    const jobId = this.idFactory();
    const createdAt = this.now().toISOString();
    const emptyExtraction: ExtractionResult = {
      events: [],
      arcs: [],
      relationships: [],
      sources: [],
      overallConfidence: 0,
    };

    const initialJob: IngestionJob = {
      id: jobId,
      source: request.source,
      status: 'extracting',
      progress: 0,
      createdAt,
      updatedAt: createdAt,
      extraction: emptyExtraction,
      validationIssues: [],
      ownerKeyId,
    };
    this.jobStore.set(initialJob);

    let extraction: ExtractionResult;
    try {
      extraction = await this.runExtractor(request, context);
    } catch (error) {
      this.jobStore.set({
        ...initialJob,
        status: 'failed',
        updatedAt: this.now().toISOString(),
      });
      throw error;
    }

    const validationIssues = validateExtraction(extraction, context?.calendar);
    const updatedAt = this.now().toISOString();

    const job: IngestionJob = {
      id: jobId,
      source: extraction.events[0]?.source.type ?? request.source,
      status: 'review',
      progress: 100,
      createdAt,
      updatedAt,
      extraction,
      validationIssues,
      ownerKeyId,
      ...(context?.calendar ? { calendar: context.calendar } : {}),
    };
    this.jobStore.set(job);

    return { jobId: job.id, status: 'review', extraction, validationIssues };
  }

  private async runExtractor(request: IngestionRequest, context?: ExtractionContext): Promise<ExtractionResult> {
    switch (request.source) {
      case 'wikipedia':
        return this.extractors.wikipedia.extract(request.wikipedia, context);
      case 'wikidata':
        return this.extractors.wikidata.extract(request.wikidata, context);
      case 'text':
        return this.extractors.text.extract(request.text, context);
    }
  }

  /** The job, or undefined when unknown or owned by a different API key. */
  getJob(jobId: string, ownerKeyId?: string): IngestionJob | undefined {
    const job = this.jobStore.get(jobId);
    if (!job) return undefined;
    if (job.ownerKeyId !== undefined && job.ownerKeyId !== ownerKeyId) return undefined;
    return job;
  }

  getPreview(jobId: string, ownerKeyId?: string): IngestionPreview {
    const job = this.requireJob(jobId, ownerKeyId);
    return {
      jobId: job.id,
      status: 'review',
      extraction: job.extraction,
      validationIssues: job.validationIssues,
    };
  }

  /** False for an unknown job, or one owned by a different API key. */
  deleteJob(jobId: string, ownerKeyId?: string): boolean {
    if (!this.getJob(jobId, ownerKeyId)) return false;
    return this.jobStore.delete(jobId);
  }

  /**
   * Apply reviewer edits and selection, re-validate, and import the result
   * through `ImportService`. Throws {@link IngestionJobNotFoundError} for an
   * unknown job (or one owned by another key), {@link IngestionJobStateError}
   * for a job that is not awaiting review, and {@link IngestionValidationError}
   * when the selected subset still has errors.
   */
  async approve(
    jobId: string,
    request: ApproveIngestionRequest,
    ownerKeyId?: string,
    /**
     * The calendars of the graph the review goes into, when the caller knows
     * them: the reviewer's dates are read and checked with these, not the
     * ones (if any) the job was extracted with. Left out, the job's.
     */
    target?: { calendar?: WorldCalendarSet }
  ): Promise<ImportResult> {
    const job = this.requireJob(jobId, ownerKeyId);
    if (job.status !== 'review') {
      throw new IngestionJobStateError(`Ingestion job ${job.id} is not awaiting review (status: ${job.status})`);
    }
    const unknown = unknownIds(job.extraction, request);
    if (unknown.length > 0) {
      throw new ValidationError(
        `The review holds no entity with these ids: ${unknown.slice(0, 5).join(', ')}`,
        'approvedEventIds',
        unknown
      );
    }
    const calendar = target ? target.calendar : job.calendar;
    const selected = selectForImport(job.extraction, request, calendar);

    const issues = validateExtraction(selected, calendar);
    const errors = issues.filter((issue) => issue.severity === 'error');
    if (errors.length > 0) {
      throw new IngestionValidationError(errors);
    }

    // Nothing chosen: nothing is imported, and the review is still there.
    if (selected.events.length + selected.arcs.length === 0) {
      throw new ValidationError('Nothing was chosen to import', 'approvedEventIds');
    }

    const exportData = toAlthistoryExport(selected, {
      graphId: request.targetGraphId,
      graphName: 'Ingestion import',
      userId: request.userId,
      now: this.now,
    });

    await this.ensureInitialized();
    // Read before the import, which would otherwise match itself.
    const repeated = await this.countRepeats(selected, request.targetGraphId);
    const result = await this.importExecutor.executeImport(exportData, {
      graphId: request.targetGraphId,
      mode: request.mode ?? 'merge',
      conflictResolution: request.conflictResolution ?? 'skip',
      userId: request.userId,
    });
    if (result.success && repeated > 0) {
      result.warnings = [
        ...(result.warnings ?? []),
        {
          path: 'data.events',
          code: 'ALREADY_IN_GRAPH',
          message:
            repeated === 1
              ? '1 imported event repeats one already in the graph (same description and date)'
              : `${repeated} imported events repeat ones already in the graph (same description and date)`,
        },
      ];
    }

    job.importResult = result;
    job.status = result.success ? 'imported' : 'failed';
    job.updatedAt = this.now().toISOString();
    this.jobStore.set(job);

    return result;
  }

  /** How many chosen events the graph already holds, by description and date. A graph that cannot be read has none. */
  private async countRepeats(selected: ExtractionResult, graphId: string | undefined): Promise<number> {
    if (!graphId || !this.existingEvents) return 0;
    const key = (description: string, timestamp: string | Date): string =>
      `${description.trim().toLowerCase()}\u0000${toAxisTime(timestamp)}`;
    const held = await this.existingEvents(graphId).catch(() => []);
    const known = new Set(held.map((event) => key(event.description, event.timestamp)));
    return selected.events.filter((event) => known.has(key(event.description, event.timestamp))).length;
  }

  async destroy(): Promise<void> {
    if (this.importExecutor.destroy) {
      await this.importExecutor.destroy();
    }
  }

  private requireJob(jobId: string, ownerKeyId?: string): IngestionJob {
    const job = this.getJob(jobId, ownerKeyId);
    if (!job) throw new IngestionJobNotFoundError(jobId);
    return job;
  }
}

/** Apply edits and the approved selection to produce the subset to import. */
export function selectForImport(
  extraction: ExtractionResult,
  request: ApproveIngestionRequest,
  calendar?: WorldCalendarSet
): ExtractionResult {
  const edits = request.edits ?? {};
  const events = extraction.events
    .map((event) => mergeEvent(event, edits[event.tempId], calendar))
    .filter((event) => hasApproved(request.approvedEventIds, event.tempId, event.selected));
  const eventIds = new Set(events.map((event) => event.tempId));

  const arcs = extraction.arcs
    .map((arc) => mergeArc(arc, edits[arc.tempId], calendar))
    .filter((arc) => hasApproved(request.approvedArcIds, arc.tempId, arc.selected));

  const relationships = extraction.relationships
    .filter((relationship) => eventIds.has(relationship.causeEventTempId))
    .filter((relationship) => eventIds.has(relationship.effectEventTempId))
    .filter((relationship) => hasApproved(request.approvedRelationshipIds, relationship.tempId, relationship.selected));

  return {
    events,
    arcs,
    relationships,
    sources: extraction.sources,
    overallConfidence: events.length > 0 ? events.reduce((sum, event) => sum + event.confidence, 0) / events.length : 0,
  };
}

/** A list that is present says what to import, an empty one nothing; without one, the selected rows. */
function hasApproved(approved: string[] | undefined, tempId: string, fallback: boolean): boolean {
  return approved ? approved.includes(tempId) : fallback;
}

/** Ids an approval names that the extraction does not hold. */
function unknownIds(extraction: ExtractionResult, request: ApproveIngestionRequest): string[] {
  const unknown = (ids: string[] | undefined, held: Array<{ tempId: string }>): string[] => {
    const known = new Set(held.map((entity) => entity.tempId));
    return (ids ?? []).filter((id) => !known.has(id));
  };
  return [
    ...unknown(request.approvedEventIds, extraction.events),
    ...unknown(request.approvedArcIds, extraction.arcs),
    ...unknown(request.approvedRelationshipIds, extraction.relationships),
  ];
}

/**
 * The timestamp a reviewer typed, as stored: read once by the package's ISO
 * reader into toISOString's spelling, with the precision the text states
 * ("1871-03" is a month). Text it cannot read is kept as typed, for the
 * validation to refuse by name. Unchanged text keeps the extraction's own.
 */
function typedTimestamp(
  typed: unknown,
  event: ExtractedEvent,
  calendar?: WorldCalendarSet
): Pick<ExtractedEvent, 'timestamp' | 'datePrecision' | 'dateCalendar'> {
  if (typeof typed !== 'string' || typed === event.timestamp) {
    return { timestamp: event.timestamp, datePrecision: event.datePrecision, dateCalendar: event.dateCalendar };
  }
  const read = readWorldTimestamp(calendar, typed);
  if (!read) return { timestamp: typed, datePrecision: undefined, dateCalendar: undefined };
  if (read.precision === 'day') return { timestamp: read.iso, datePrecision: undefined, dateCalendar: undefined };
  return { timestamp: read.iso, datePrecision: read.precision, dateCalendar: read.calendar };
}

/**
 * An extraction's time on the axis (exact, not a double), null unless it is a date the one rule
 * reads (`readWorldTimestamp`): ISO 8601, and in a world an ISO date or date
 * and time (a Gregorian month or year is no period of the world's; the
 * reviewer's text in the world's notation was read into ISO already).
 * Ingestion is where a model's or a reviewer's text first enters, so prose
 * ("Feb 14 1870") is refused here, as the review shows it ("Not a date"),
 * rather than read leniently later in the server's zone.
 */
function strictTime(text: string, calendar?: WorldCalendarSet): bigint | null {
  if (!parseIsoInstant(String(text).trim())) return null;
  const read = readWorldTimestamp(calendar, String(text));
  return read ? read.time : null;
}

function mergeEvent(
  event: ExtractedEvent,
  edit: ExtractedEdit | undefined,
  calendar?: WorldCalendarSet
): ExtractedEvent {
  if (!edit) return event;
  return {
    ...event,
    description: typeof edit.description === 'string' ? edit.description : event.description,
    actor: typeof edit.actor === 'string' ? edit.actor : event.actor,
    target: typeof edit.target === 'string' ? edit.target : event.target,
    ...typedTimestamp(edit.timestamp, event, calendar),
    confidence: typeof edit.confidence === 'number' ? edit.confidence : event.confidence,
    selected: typeof edit.selected === 'boolean' ? edit.selected : event.selected,
    edited: true,
  };
}

function mergeArc(arc: ExtractedArc, edit: ExtractedEdit | undefined, calendar?: WorldCalendarSet): ExtractedArc {
  if (!edit) return arc;
  return {
    ...arc,
    name: typeof edit.name === 'string' ? edit.name : arc.name,
    description: typeof edit.description === 'string' ? edit.description : arc.description,
    start_time:
      typeof edit.start_time === 'string'
        ? (readWorldTimestamp(calendar, edit.start_time)?.iso ?? edit.start_time)
        : arc.start_time,
    end_time:
      typeof edit.end_time === 'string'
        ? (readWorldTimestamp(calendar, edit.end_time, 'end')?.iso ?? edit.end_time)
        : arc.end_time,
    level: typeof edit.level === 'number' ? edit.level : arc.level,
    confidence: typeof edit.confidence === 'number' ? edit.confidence : arc.confidence,
    selected: typeof edit.selected === 'boolean' ? edit.selected : arc.selected,
    edited: true,
  };
}

/**
 * Validation over an extraction. Errors block import; warnings are surfaced to
 * the reviewer. Mirrors the required-field rules `ImportService` enforces so a
 * reviewer sees the problem before approving rather than after.
 */
export function validateExtraction(extraction: ExtractionResult, calendar?: WorldCalendarSet): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const eventIds = new Set<string>();
  const seen = new Set<string>();

  for (const event of extraction.events) {
    if (seen.has(event.tempId)) {
      issues.push(issue(event.tempId, 'event', 'error', 'Duplicate entity id in extraction'));
    }
    seen.add(event.tempId);
    eventIds.add(event.tempId);

    if (!event.description.trim()) {
      issues.push(issue(event.tempId, 'event', 'error', 'Event description is required'));
    }
    if (!event.actor.trim()) {
      issues.push(issue(event.tempId, 'event', 'error', 'Event actor is required'));
    }
    if (!event.target.trim()) {
      issues.push(issue(event.tempId, 'event', 'error', 'Event target is required'));
    }
    const time = strictTime(event.timestamp, calendar);
    if (!event.timestamp.trim()) {
      issues.push(issue(event.tempId, 'event', 'error', 'No date yet: give one to import this row'));
    } else if (time === null) {
      issues.push(issue(event.tempId, 'event', 'error', `Invalid event timestamp: ${event.timestamp}`));
    } else if (!calendar && time > BigInt(Date.now())) {
      // (An invented world's timeline has no "now".)
      issues.push(issue(event.tempId, 'event', 'warning', 'Event timestamp is in the future'));
    }
    if (event.confidence < 0 || event.confidence > 1) {
      issues.push(issue(event.tempId, 'event', 'warning', 'Event confidence is outside 0..1'));
    }
    // The limits every write door applies (#86): approval may not store more.
    for (const problem of overTextLimits({ ...event }, ['description', 'actor', 'target'])) {
      issues.push(issue(event.tempId, 'event', 'error', problem));
    }
  }

  for (const arc of extraction.arcs) {
    if (seen.has(arc.tempId)) {
      issues.push(issue(arc.tempId, 'arc', 'error', 'Duplicate entity id in extraction'));
    }
    seen.add(arc.tempId);

    if (!arc.name.trim()) {
      issues.push(issue(arc.tempId, 'arc', 'error', 'Arc name is required'));
    }
    const start = strictTime(arc.start_time, calendar);
    const end = strictTime(arc.end_time, calendar);
    if (start === null || end === null) {
      issues.push(issue(arc.tempId, 'arc', 'error', 'Arc start/end must be valid timestamps'));
    } else {
      // The rules the Arc model holds an arc to, as the importer checks them:
      // refused here, the reviewer can fix it, where the import would fail the job.
      const problem = arcSpanProblem(start - end);
      if (problem === 'starts after it ends')
        issues.push(issue(arc.tempId, 'arc', 'error', 'Arc start_time is after end_time'));
      if (problem === 'does not last') {
        issues.push(
          issue(
            arc.tempId,
            'arc',
            'error',
            'Arc start_time and end_time are the same instant: an arc must end after it starts'
          )
        );
      }
    }
    if (!isArcLevel(arc.level)) {
      issues.push(issue(arc.tempId, 'arc', 'error', 'Arc level must be a non-negative integer'));
    }
    for (const problem of overTextLimits({ ...arc }, ['name', 'description'])) {
      issues.push(issue(arc.tempId, 'arc', 'error', problem));
    }
  }

  for (const relationship of extraction.relationships) {
    if (!eventIds.has(relationship.causeEventTempId)) {
      issues.push(
        issue(relationship.tempId, 'relationship', 'error', 'Relationship cause event is not part of the extraction')
      );
    }
    if (!eventIds.has(relationship.effectEventTempId)) {
      issues.push(
        issue(relationship.tempId, 'relationship', 'error', 'Relationship effect event is not part of the extraction')
      );
    }
    if (relationship.confidence < 0 || relationship.confidence > 1) {
      issues.push(issue(relationship.tempId, 'relationship', 'warning', 'Relationship confidence is outside 0..1'));
    }
    // Its reasoning becomes the link's evidence.
    for (const problem of overTextLimits({ evidence: relationship.reasoning }, ['evidence'])) {
      issues.push(issue(relationship.tempId, 'relationship', 'error', problem));
    }
  }

  return issues;
}

function issue(
  entityTempId: string,
  entityType: ValidationIssue['entityType'],
  severity: ValidationIssue['severity'],
  message: string
): ValidationIssue {
  return { entityTempId, entityType, severity, message };
}

/** How an entity was read: by a language model, by text rules, or taken from structured data. */
export function extractionMethodOf(type: ExtractionResultSource): 'model' | 'rules' | 'data' {
  return type === 'llm' ? 'model' : type === 'wikidata' ? 'data' : 'rules';
}

export interface ExportConversionOptions {
  graphId?: string;
  graphName: string;
  userId?: string;
  now: () => Date;
}

/** Convert a reviewed extraction into the export shape `ImportService` accepts. */
export function toAlthistoryExport(extraction: ExtractionResult, options: ExportConversionOptions): AlthistoryExport {
  const exportedAt = options.now().toISOString();

  const events: ExportedEvent[] = extraction.events.map((event) => ({
    id: event.tempId,
    description: event.description,
    actor: event.actor,
    target: event.target,
    timestamp: event.timestamp,
    metadata: {
      confidence: event.confidence,
      ...(event.datePrecision && event.datePrecision !== 'day'
        ? { datePrecision: event.datePrecision, ...(event.dateCalendar ? { dateCalendar: event.dateCalendar } : {}) }
        : {}),
      extractionSource: event.source.type,
      extractionMethod: extractionMethodOf(event.source.type),
      aiGenerated: event.source.type === 'llm',
      sourceUrl: event.source.url,
      articleTitle: event.source.articleTitle,
      wikidataId: event.source.wikidataId,
      edited: event.edited,
    },
    sourceRef: event.source.url,
  }));

  const arcs: ExportedArc[] = extraction.arcs.map((arc) => ({
    id: arc.tempId,
    name: arc.name,
    description: arc.description,
    start_time: arc.start_time,
    end_time: arc.end_time,
    level: arc.level,
    parent_arc_id: null,
    metadata: {
      confidence: arc.confidence,
      extractionSource: arc.source.type,
      aiGenerated: arc.source.type === 'llm',
      sourceUrl: arc.source.url,
    },
    sourceRef: arc.source.url,
  }));

  const relationships: ExportedRelationship[] = extraction.relationships.map((relationship) => ({
    id: relationship.tempId,
    cause_event_id: relationship.causeEventTempId,
    effect_event_id: relationship.effectEventTempId,
    weight: relationship.weight,
    evidence: relationship.reasoning,
    confidence: relationship.confidence,
    relationship_type: 'direct',
    sourceRef: relationship.source.url,
  }));

  const sources = buildProvenanceSources(extraction);
  const provenance: ExportProvenance = {
    sources,
    importHistory: [
      {
        id: options.now().toISOString(),
        importedAt: exportedAt,
        entityCount: events.length + arcs.length + relationships.length,
        userId: options.userId,
      },
    ],
  };

  const data = { events, arcs, causalRelationships: relationships, inferredPressures: [] };
  const checksum = crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');

  return {
    version: exportVersionOf({ events, arcs }),
    metadata: {
      graphId: options.graphId ?? '',
      graphName: options.graphName,
      exportedAt,
      sourceVersion: '1.0.0',
      graphVersion: 0,
      checksum,
    },
    data,
    provenance,
  };
}

function buildProvenanceSources(extraction: ExtractionResult): DataSource[] {
  const byType = new Map<string, DataSource>();
  for (const source of extraction.sources) {
    const key = `${source.type}:${source.url ?? ''}`;
    const existing = byType.get(key);
    if (existing) {
      existing.entityIds = [...existing.entityIds, ...source.entityIds];
      existing.confidence = Math.max(existing.confidence, source.confidence);
    } else {
      byType.set(key, { ...source, entityIds: [...source.entityIds] });
    }
  }

  // Record the extraction model type even when an extractor supplied no
  // DataSource (e.g. an empty extraction), so provenance is always explicit.
  if (byType.size === 0) {
    byType.set('text-extraction', {
      id: 'text-extraction-source',
      type: 'text-extraction',
      accessedAt: new Date().toISOString(),
      confidence: 0,
      entityIds: [],
    });
  }

  return [...byType.values()];
}
