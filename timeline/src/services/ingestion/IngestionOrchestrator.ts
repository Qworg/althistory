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
import { withGraphWrite } from '../../utils/graphWriteLock';
import * as crypto from 'crypto';
import { AppError, CalendarChangedError, ValidationError } from '../../utils/errors';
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
import { type LostDate, datedFor, lostDateIssue } from './reviewDates';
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
  status: 'extracting' | 'review' | 'importing' | 'imported' | 'failed';
  /** The server stopped while this review was being imported: it may be in the graph already. */
  interrupted?: boolean;
  /** The graph an import under way is writing into ('' when it names none); absent before there is one. */
  writingInto?: string;
  /** The graphs that imports cut off by a restart were writing into. */
  maybeImportedInto?: string[];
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
  list(): IngestionJob[];
  delete(id: string): boolean;
}

/** A review is dropped a week after it last changed. */
const JOB_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
/** The most the saved reviews take on disk; the oldest go first. */
const MAX_SAVED_BYTES = 50 * 1024 * 1024;

/**
 * Bounded in-memory store. Evicted oldest-first once `maxJobs` is reached, and
 * a job past its week is gone at the next read or write.
 */
export class InMemoryIngestionJobStore implements IngestionJobStore {
  private readonly jobs = new Map<string, IngestionJob>();

  constructor(
    private readonly maxJobs: number = 200,
    protected readonly now: () => Date = () => new Date()
  ) {}

  set(job: IngestionJob): void {
    this.expire();
    this.jobs.delete(job.id);
    this.jobs.set(job.id, job);
    for (const [id, held] of this.jobs) {
      if (this.jobs.size <= this.maxJobs) break;
      // One being imported is never dropped.
      if (held.status !== 'importing' && id !== job.id) this.delete(id);
    }
  }

  get(id: string): IngestionJob | undefined {
    const job = this.jobs.get(id);
    if (job && this.isExpired(job)) {
      this.delete(id);
      return undefined;
    }
    return job;
  }

  list(): IngestionJob[] {
    this.expire();
    return [...this.jobs.values()];
  }

  delete(id: string): boolean {
    return this.jobs.delete(id);
  }

  protected ids(): string[] {
    return [...this.jobs.keys()];
  }

  protected isImporting(id: string): boolean {
    return this.jobs.get(id)?.status === 'importing';
  }

  protected isExpired(job: IngestionJob): boolean {
    // One being imported is in use, however old.
    return job.status !== 'importing' && this.now().getTime() - Date.parse(job.updatedAt) > JOB_LIFETIME_MS;
  }

  private expire(): void {
    for (const job of [...this.jobs.values()]) if (this.isExpired(job)) this.delete(job.id);
  }
}

/**
 * The in-memory store, kept as one file per job, so a review survives a
 * restart. The files hold pasted text, so they live in the data directory with
 * the graphs. A file that cannot be read is set aside as `<name>.bad` and never
 * stops the server.
 */
export class FileIngestionJobStore extends InMemoryIngestionJobStore {
  private readonly sizes = new Map<string, number>();

  constructor(
    private readonly directory: string,
    maxJobs: number = 200,
    now: () => Date = () => new Date(),
    private readonly maxBytes: number = MAX_SAVED_BYTES
  ) {
    super(maxJobs, now);
    this.load();
  }

  override set(job: IngestionJob): void {
    super.set(job);
    this.save(job);
    let total = [...this.sizes.values()].reduce((sum, size) => sum + size, 0);
    for (const id of this.ids()) {
      if (total <= this.maxBytes) break;
      if (id === job.id || this.isImporting(id)) continue;
      total -= this.sizes.get(id) ?? 0;
      this.delete(id);
    }
  }

  override delete(id: string): boolean {
    if (this.sizes.delete(id)) this.attempt('removed', () => fs.rmSync(this.fileOf(id), { force: true }));
    return super.delete(id);
  }

  private fileOf(id: string): string {
    return path.join(this.directory, `${id}.json`);
  }

  private load(): void {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn('Saved ingestion reviews could not be read', { directory: this.directory });
      }
    }
    const found: Array<{ job: IngestionJob; size: number }> = [];
    for (const name of names) {
      const file = path.join(this.directory, name);
      if (name.endsWith('.tmp')) this.attempt('removed', () => fs.rmSync(file, { force: true }));
      if (!name.endsWith('.json')) continue;
      const read = readJob(file, name.slice(0, -'.json'.length));
      if (!read) {
        logger.warn('A saved ingestion review could not be read; it is kept aside', { file: `${file}.bad` });
        this.attempt('set aside', () => fs.renameSync(file, `${file}.bad`));
      } else {
        found.push(read);
      }
    }
    found.sort((a, b) => a.job.updatedAt.localeCompare(b.job.updatedAt));
    for (const { job, size } of found) {
      this.sizes.set(job.id, size);
      // An extraction cut off by the restart is never finished.
      if (job.status === 'extracting' || this.isExpired(job)) {
        this.delete(job.id);
        continue;
      }
      // An import cut off by it may have written: only a confirmed approval runs it again.
      super.set(job.status === 'importing' ? cutOffImport(job) : job);
    }
  }

  /** Whole or not at all. A write that fails leaves the job in memory, as before. */
  private save(job: IngestionJob): void {
    if (!SAFE_JOB_ID.test(job.id)) return;
    this.attempt('saved', () => {
      const text = JSON.stringify(job);
      fs.mkdirSync(this.directory, { recursive: true });
      const temporary = `${this.fileOf(job.id)}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, text, { mode: 0o600 });
      fs.renameSync(temporary, this.fileOf(job.id));
      this.sizes.set(job.id, Buffer.byteLength(text));
    });
  }

  private attempt(done: string, run: () => void): void {
    try {
      run();
    } catch (error) {
      logger.warn(`An ingestion review could not be ${done}`, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/** A job whose import a restart cut off, awaiting review again. */
function cutOffImport({ writingInto, ...job }: IngestionJob): IngestionJob {
  // With no graph yet, nothing can have been written.
  if (writingInto === undefined) return { ...job, status: 'review' };
  return {
    ...job,
    status: 'review',
    interrupted: true,
    maybeImportedInto: [...(job.maybeImportedInto ?? []), writingInto],
  };
}

const SAFE_JOB_ID = /^[A-Za-z0-9_-]+$/;

const JOB_STATUSES: ReadonlySet<unknown> = new Set(['extracting', 'review', 'importing', 'imported', 'failed']);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The job a file holds, or null when it is not one. */
function readJob(file: string, id: string): { job: IngestionJob; size: number } | null {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const job: unknown = JSON.parse(text);
    if (!isObject(job) || job.id !== id || !SAFE_JOB_ID.test(id) || !JOB_STATUSES.has(job.status)) return null;
    if (typeof job.updatedAt !== 'string' || !parseIsoInstant(job.updatedAt)) return null;
    const { extraction } = job;
    if (!isObject(extraction) || !Array.isArray(job.validationIssues) || !Array.isArray(extraction.sources))
      return null;
    for (const list of [extraction.events, extraction.arcs, extraction.relationships]) {
      if (!Array.isArray(list) || !list.every((item) => isObject(item) && typeof item.tempId === 'string')) return null;
    }
    return { job: job as unknown as IngestionJob, size: Buffer.byteLength(text) };
  } catch {
    return null;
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

/** A graph made for one approval, and removed again if the import does not go in. */
export interface NewTargetGraph {
  /** Make the graph, hidden. */
  create(): Promise<string>;
  /** Show it: the import into it has succeeded. */
  release(graphId: string): Promise<void>;
  remove(graphId: string): Promise<void>;
}

/** Remove a graph made for an import that did not go in. A failure here never hides why it did not. */
async function discard(graph: NewTargetGraph, graphId: string): Promise<void> {
  try {
    await graph.remove(graphId);
  } catch (error) {
    // Left hidden: the next start removes it.
    logger.warn('A graph made for a failed import could not be removed', {
      graphId,
      error: error instanceof Error ? error.message : String(error),
    });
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
  /** Import a review again although an earlier import of it may have written. */
  confirmReimport?: boolean;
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
  /** Whether a graph is there to be opened: asked after a restart cut off an import into it. */
  graphKept?: (graphId: string) => Promise<boolean>;
  existingEvents?: (graphId: string) => Promise<Array<{ description: string; timestamp: string | Date }>>;
  now?: () => Date;
  idFactory?: () => string;
}

export class IngestionOrchestrator {
  private readonly extractors: IngestionOrchestratorDeps['extractors'];
  private readonly importExecutor: ImportExecutor;
  private readonly jobStore: IngestionJobStore;
  private readonly existingEvents: IngestionOrchestratorDeps['existingEvents'];
  private readonly graphKept: IngestionOrchestratorDeps['graphKept'];
  private readonly now: () => Date;
  private readonly idFactory: () => string;
  private initPromise: Promise<void> | null = null;
  private readonly approving = new Set<string>();

  constructor(deps: IngestionOrchestratorDeps) {
    this.extractors = deps.extractors;
    this.importExecutor = deps.importExecutor;
    this.jobStore = deps.jobStore ?? new InMemoryIngestionJobStore(200, deps.now);
    this.existingEvents = deps.existingEvents;
    this.graphKept = deps.graphKept;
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

  /** The key's own jobs, newest first. */
  listJobs(ownerKeyId?: string): IngestionJob[] {
    return this.jobStore
      .list()
      .filter((job) => job.ownerKeyId === undefined || job.ownerKeyId === ownerKeyId)
      .reverse();
  }

  /** The review as extracted, or with `target` its dates as an approval into that graph would write them. */
  getPreview(jobId: string, ownerKeyId?: string, target?: { calendar?: WorldCalendarSet }): IngestionPreview {
    const job = this.requireJob(jobId, ownerKeyId);
    const { extraction, lost } = target
      ? datedFor(job.extraction, job.calendar, target.calendar)
      : { extraction: job.extraction, lost: [] };
    return {
      jobId: job.id,
      status: job.status,
      extraction,
      validationIssues:
        extraction === job.extraction
          ? job.validationIssues
          : [
              ...lost.map(lostDateIssue),
              // Said once: a row without its date is not also one with an invalid date.
              ...validateExtraction(extraction, target?.calendar).filter(
                (found) => !lost.some((date) => date.tempId === found.entityTempId && isAboutDates(found))
              ),
            ],
    };
  }

  /** False for an unknown job, or one owned by a different API key. */
  deleteJob(jobId: string, ownerKeyId?: string): boolean {
    if (!this.getJob(jobId, ownerKeyId)) return false;
    if (this.approving.has(jobId)) {
      throw new IngestionJobStateError(`Ingestion job ${jobId} is being imported and cannot be discarded now`);
    }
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
    target?: { calendar?: WorldCalendarSet; /** The graph's `calendarMark` when they were read. */ readAt?: number },
    /** Makes the graph to write into, once the approval has passed every check. */
    newGraph?: NewTargetGraph
  ): Promise<ImportResult> {
    // Awaited only for a review a restart cut off, and before the job is looked
    // at: an ordinary approval is saved as `importing` in the turn it arrives.
    const pending = this.requireJob(jobId, ownerKeyId);
    const cutOff =
      request.confirmReimport !== true && pending.maybeImportedInto ? await this.mayBeImported(pending) : false;
    const job = this.requireJob(jobId, ownerKeyId);
    // A second approval while the first is still writing would import twice.
    if (this.approving.has(job.id)) {
      throw new IngestionJobStateError(`Ingestion job ${job.id} is already being approved`);
    }
    if (job.status !== 'review') {
      throw new IngestionJobStateError(`Ingestion job ${job.id} is not awaiting review (status: ${job.status})`);
    }
    if (cutOff) {
      throw new IngestionJobStateError(
        `Ingestion job ${job.id} may already have been imported: the server stopped during its import. ` +
          'Check the graph, then approve again with "confirmReimport": true.'
      );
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
    // A new graph takes the dates where they are: it has no calendar to have changed.
    const dated = newGraph
      ? { extraction: job.extraction, lost: [] }
      : datedFor(job.extraction, job.calendar, calendar);
    const selected = selectForImport(dated.extraction, withoutSameDates(request, job.extraction), calendar);
    const undated = dated.lost.filter((date) => isStillLost(date, selected));
    if (undated.length > 0) throw datesNotInCalendar(undated, request.targetGraphId ?? '');

    const issues = validateExtraction(selected, calendar);
    const errors = issues.filter((issue) => issue.severity === 'error');
    if (errors.length > 0) {
      throw new IngestionValidationError(errors);
    }

    // Nothing chosen: nothing is imported, and the review is still there.
    if (selected.events.length + selected.arcs.length === 0) {
      throw new ValidationError('Nothing was chosen to import', 'approvedEventIds');
    }

    // Saved before anything is awaited, so a restart knows an import had begun.
    this.approving.add(job.id);
    job.writingInto = newGraph ? undefined : (request.targetGraphId ?? '');
    this.record(job, 'importing');
    try {
      await this.ensureInitialized();
      // Hidden until the import succeeds: a server stopped before then removes it at its next start.
      const created = newGraph ? await newGraph.create() : undefined;
      const graphId = created ?? request.targetGraphId;
      let result: ImportResult;
      try {
        if (created) {
          job.writingInto = created;
          this.record(job, 'importing');
        }
        const exportData = toAlthistoryExport(selected, {
          graphId,
          graphName: 'Ingestion import',
          // What the dates were read with: only then is one not of the graph's worth a warning.
          calendar: job.calendar && (calendar ?? job.calendar),
          userId: request.userId,
          now: this.now,
        });
        let repeated = 0;
        const run = async (): Promise<ImportResult> => {
          // Read before the import, which would otherwise match itself.
          repeated = await this.countRepeats(selected, graphId);
          return this.importExecutor.executeImport(exportData, {
            graphId,
            mode: request.mode ?? 'merge',
            conflictResolution: request.conflictResolution ?? 'skip',
            userId: request.userId,
          });
        };
        // One turn on the graph, so what it is said to repeat is what the import found there.
        result = await (graphId
          ? withGraphWrite(graphId, run, { datesReadAt: created ? undefined : target?.readAt })
          : run());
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
        if (created && result.success) await newGraph!.release(created);
      } catch (error) {
        if (created) await discard(newGraph!, created);
        throw error;
      }
      delete job.writingInto;
      if (created && !result.success) {
        // As for a thrown error: nothing is left, and the review can be approved again.
        await discard(newGraph!, created);
        this.record(job, 'review');
        return result;
      }

      job.importResult = result;
      // What was imported is in the graph now; the text need not be kept.
      if (result.success) {
        job.extraction = { events: [], arcs: [], relationships: [], sources: [], overallConfidence: 0 };
        job.validationIssues = [];
      }
      delete job.interrupted;
      delete job.maybeImportedInto;
      this.record(job, result.success ? 'imported' : 'failed');

      return result;
    } catch (error) {
      delete job.writingInto;
      this.record(job, 'review');
      throw error;
    } finally {
      this.approving.delete(job.id);
    }
  }

  private record(job: IngestionJob, status: IngestionJob['status']): void {
    job.status = status;
    job.updatedAt = this.now().toISOString();
    this.jobStore.set(job);
  }

  /** Whether an import a restart cut off may be in a graph that is still there. */
  private async mayBeImported(job: IngestionJob): Promise<boolean> {
    for (const graphId of job.maybeImportedInto ?? []) {
      // No graph named, or one that cannot be read, counts as there.
      if (!graphId || !this.graphKept || (await this.graphKept(graphId).catch(() => true))) return true;
    }
    return false;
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

const isAboutDates = ({ message }: ValidationIssue): boolean =>
  /^(No date yet|Invalid event timestamp|Arc start)/.test(message);

/** Whether a chosen row still lacks the date it lost: the reviewer gave it no other. */
const isStillLost = ({ tempId, type, field }: LostDate, selected: ExtractionResult): boolean =>
  (type === 'event' ? selected.events : selected.arcs).some(
    (row) => row.tempId === tempId && !(row as unknown as Record<string, unknown>)[field]
  );

/** The edits, without the dates that say what was extracted: those are the review's own, read again with its rows. */
function withoutSameDates(request: ApproveIngestionRequest, held: ExtractionResult): ApproveIngestionRequest {
  if (!request.edits) return request;
  const rows = new Map<string, object>([...held.events, ...held.arcs].map((row) => [row.tempId, row]));
  const edits = Object.entries(request.edits).map(([tempId, edit]) => {
    const row = rows.get(tempId) as Record<string, unknown> | undefined;
    const kept = Object.entries(edit).filter(
      ([field, value]) => !(['timestamp', 'start_time', 'end_time'].includes(field) && value === row?.[field])
    );
    return [tempId, Object.fromEntries(kept) as ExtractedEdit];
  });
  return { ...request, edits: Object.fromEntries(edits) as Record<string, ExtractedEdit> };
}

/** The graph's calendars do not have some dates of the rows to import: nothing is written, and what to do is said. */
function datesNotInCalendar(lost: LostDate[], graphId: string): CalendarChangedError {
  const shown = lost.slice(0, 3).map(({ written, reason }) => `“${written}” (${reason})`);
  const more = lost.length > shown.length ? ` and ${lost.length - shown.length} more` : '';
  return new CalendarChangedError(
    graphId,
    `The text was read with other calendars than the graph has now, and the graph's do not have ${shown.join(', ')}${more}. ` +
      'Nothing was imported. Give those rows a date of the graph’s calendar, leave them out, or extract the text again.',
    lost
  );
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
  /** The world calendars the dates are of. */
  calendar?: WorldCalendarSet;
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
      ...(options.calendar ? { calendar: options.calendar } : {}),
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
