/**
 * Async Job model for long-running operations like export, import, and ingestion
 */

import type { WorldCalendarSet } from '@althistory/calendar';

export type JobType = 'export' | 'import' | 'ingest' | 'copy';
export type JobStatus = 'pending' | 'processing' | 'completed' | 'failed' | 'cancelled';

/**
 * Delivery state of a job's webhook notification. This is deliberately
 * separate from the job's own `status`/`error`: a delivery failure does not
 * mean the job failed, so it must not be written into `error` (which the UI
 * only surfaces for failed jobs).
 *
 * - `delivered`: the endpoint accepted the payload.
 * - `failed`: delivery was attempted and gave up (attempts exhausted, or a
 *   non-retryable response such as a 4xx).
 * - `abandoned`: delivery was attempted but the service stopped before it could
 *   complete, so no further retry will be made.
 * - `undefined`: delivery has never been attempted (no webhook configured, or
 *   it has not started yet).
 */
export type WebhookDeliveryStatus = 'delivered' | 'failed' | 'abandoned';

/** A job as its file holds it: what it shows, and the secret its webhook is signed with. */
export type StoredJob = IAsyncJob & { webhookSecret?: string };

export interface IAsyncJob {
  id: string;
  type: JobType;
  status: JobStatus;
  progress: number;
  progressMessage?: string;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  expiresAt: string;
  parameters: JobParameters;
  result?: JobResult;
  webhookUrl?: string;
  webhookSent?: boolean;
  webhookDeliveryStatus?: WebhookDeliveryStatus;
  webhookDeliveryError?: string;
  error?: string;
}

export type JobParameters = ExportJobParams | ImportJobParams | IngestJobParams | CopyJobParams;

/** A graph copy (see services/graphCopyJobs.ts): the copy's id, to the API, is `targetGraphId`. */
export interface CopyJobParams {
  type: 'copy';
  sourceGraphId: string;
  targetGraphId: string;
  /** The copy's name, for its status once its graph is gone. */
  targetName?: string;
  copyType: 'full' | 'time_range' | 'filtered';
  requestedBy?: string;
  /**
   * The target graph was made `copying`, and made `active` only once the
   * copy completed (#47): a job left unfinished whose graph is `active`
   * finished, and only its end went unrecorded. Absent on older jobs, whose
   * graph was active while it filled.
   */
  madeCopying?: boolean;
}

/** The files an export is written to: the export document, or a document to read, as Markdown or as a page. */
export const EXPORT_FILE_FORMATS = ['json', 'readable', 'html'] as const;
export type ExportFileFormat = (typeof EXPORT_FILE_FORMATS)[number];

/** How many of each kind of record a file holds. */
export interface ExportCounts {
  events: number;
  arcs: number;
  relationships: number;
  pressures: number;
  /** How many records of the graph could not be read, so that the file does not have them; absent when all could. */
  unreadable?: number;
}

export interface ExportJobParams {
  type: 'export';
  /** `json` when absent. */
  format?: ExportFileFormat;
  graphId: string;
  scope: 'full' | 'filtered';
  filters?: ExportFilters;
  includeProvenance: boolean;
  /** Pin the export to a committed version; absent means the head. */
  version?: number;
  /** The graph's calendars (null: none) when it was asked for, where a bound of its range is an instant. */
  rangeReadIn?: WorldCalendarSet | null;
  /**
   * Embed the entity each cross-graph reference points at (Req 4.4).
   *
   * Off by default: embedding copies another graph's data into the file the
   * caller downloads, so it has to be asked for deliberately.
   */
  embedReferences?: boolean;
  /**
   * The id of the API key that asked for the export.
   *
   * A job runs long after the request, so it cannot ask the requester
   * whether it may read a referenced graph. It looks the key up again and
   * re-checks; a key that has been revoked since cannot embed anything.
   */
  requestedBy?: string;
}

export interface ExportFilters {
  /** An end left out is open. */
  timeRange?: { start?: string; end?: string };
  actors?: string[];
  targets?: string[];
  arcIds?: string[];
  eventIds?: string[];
}

export interface ImportJobParams {
  type: 'import';
  graphId: string;
  mode: 'merge' | 'replace' | 'create-new';
  conflictResolution: 'skip' | 'overwrite' | 'rename';
  dataChecksum: string;
}

export interface IngestJobParams {
  type: 'ingest';
  source: WikipediaIngestParams | WikidataIngestParams | TextIngestParams;
}

export interface WikipediaIngestParams {
  sourceType: 'wikipedia';
  url: string;
  followLinks: boolean;
  linkDepth: number;
  linkFilter?: string;
  maxPages: number;
}

export interface WikidataIngestParams {
  sourceType: 'wikidata';
  queryType: 'historical-events' | 'person-timeline' | 'custom';
  parameters: Record<string, string>;
  limit: number;
}

export interface TextIngestParams {
  sourceType: 'text';
  text: string;
  context?: ExtractionContext;
  useLLM: boolean;
}

export interface ExtractionContext {
  defaultTimeRange?: { start: string; end: string };
  defaultActors?: string[];
  knownEntities?: string[];
  locale?: string;
  instructions?: string;
}

/**
 * A job error or warning. Export and ingest jobs report plain strings; the
 * import job stores its own ImportResult here, whose errors and warnings carry
 * `path`, `message` and `code`.
 *
 * The value is passed through to API responses unchanged (see the export and
 * import routes, which return `job.result` verbatim), so this type describes
 * what is actually stored rather than forcing the import path into a lossy
 * string shape or lying about the runtime shape.
 */
export type JobErrorEntry = string | { path: string; message: string; code: string };
export type JobWarningEntry = string | { path: string; message: string; code: string };

export interface JobResult {
  outputPath?: string;
  summary?: Record<string, unknown>;
  errors?: JobErrorEntry[];
  warnings?: JobWarningEntry[];
}

/**
 * AsyncJob class with state management
 */
export class AsyncJob implements IAsyncJob {
  public readonly id: string;
  public readonly type: JobType;
  public status: JobStatus;
  public progress: number;
  public progressMessage?: string;
  public readonly createdAt: string;
  public startedAt?: string;
  public completedAt?: string;
  public readonly expiresAt: string;
  public readonly parameters: JobParameters;
  public result?: JobResult;
  public readonly webhookUrl?: string;
  /**
   * What the webhook is signed with. In the job's file only ({@link toStorage}),
   * never in `toJSON`, and forgotten once the delivery has ended.
   */
  public webhookSecret?: string;
  public webhookSent: boolean;
  public webhookDeliveryStatus?: WebhookDeliveryStatus;
  public webhookDeliveryError?: string;
  public error?: string;

  constructor(data: CreateJobData) {
    this.id = data.id || this.generateId();
    this.type = data.type;
    this.status = data.status || 'pending';
    this.progress = 0;
    this.createdAt = data.createdAt || new Date().toISOString();
    this.expiresAt = data.expiresAt || this.calculateExpiry();
    // SAFETY: Callers that omit `parameters` only supply a generic `metadata`
    // bag (see CreateJobData); the cast is the model's existing escape hatch
    // for that generic shape and is not used by the typed export/import/ingest
    // paths, which always pass a concrete JobParameters value.
    this.parameters = data.parameters || ({ type: data.type, metadata: data.metadata } as unknown as JobParameters);
    this.webhookUrl = data.webhookUrl;
    this.webhookSecret = data.webhookSecret;
    this.webhookSent = false;
  }

  /**
   * Start processing the job
   */
  start(): void {
    if (this.status !== 'pending') {
      throw new Error(`Cannot start job in ${this.status} status`);
    }
    this.status = 'processing';
    this.startedAt = new Date().toISOString();
  }

  /**
   * Update job progress
   */
  updateProgress(progress: number): void {
    if (this.status !== 'processing') {
      throw new Error(`Cannot update progress for job in ${this.status} status`);
    }
    this.progress = Math.max(0, Math.min(100, progress));
  }

  /**
   * Complete the job successfully
   */
  complete(result: JobResult): void {
    if (this.status !== 'processing') {
      throw new Error(`Cannot complete job in ${this.status} status`);
    }
    this.status = 'completed';
    this.progress = 100;
    this.completedAt = new Date().toISOString();
    this.result = result;
  }

  /**
   * Fail the job. A cancelled job stays cancelled: work that notices the
   * cancel by an error must not turn it into a failure. (A completed job may
   * still fail: its result could not be saved.)
   */
  fail(error: string): void {
    if (this.status === 'cancelled') {
      throw new Error(`Cannot fail job in ${this.status} status`);
    }
    this.status = 'failed';
    this.completedAt = new Date().toISOString();
    this.error = error;
  }

  /**
   * Cancel the job
   */
  cancel(): void {
    if (this.status === 'completed' || this.status === 'failed') {
      throw new Error(`Cannot cancel job in ${this.status} status`);
    }
    this.status = 'cancelled';
    this.completedAt = new Date().toISOString();
    // A cancelled job sends no webhook.
    this.webhookSecret = undefined;
  }

  /**
   * Mark webhook as sent
   */
  markWebhookSent(): void {
    this.webhookSent = true;
  }

  /**
   * Check if job has expired
   */
  isExpired(): boolean {
    return new Date() > new Date(this.expiresAt);
  }

  /**
   * Convert to plain object
   */
  toJSON(): IAsyncJob {
    return {
      id: this.id,
      type: this.type,
      status: this.status,
      progress: this.progress,
      progressMessage: this.progressMessage,
      createdAt: this.createdAt,
      startedAt: this.startedAt,
      completedAt: this.completedAt,
      expiresAt: this.expiresAt,
      parameters: this.parameters,
      result: this.result,
      webhookUrl: this.webhookUrl,
      webhookSent: this.webhookSent,
      webhookDeliveryStatus: this.webhookDeliveryStatus,
      webhookDeliveryError: this.webhookDeliveryError,
      error: this.error,
    };
  }

  /** Convert to the object the job's file holds. */
  toStorage(): StoredJob {
    return { ...this.toJSON(), webhookSecret: this.webhookSecret };
  }

  /**
   * Create from plain object
   */
  static fromJSON(data: StoredJob): AsyncJob {
    const job = new AsyncJob({
      id: data.id,
      type: data.type,
      parameters: data.parameters,
      webhookUrl: data.webhookUrl,
      webhookSecret: data.webhookSecret,
      expiresAt: data.expiresAt,
      createdAt: data.createdAt,
    });
    job.status = data.status;
    job.progress = data.progress;
    job.progressMessage = data.progressMessage;
    job.startedAt = data.startedAt;
    job.completedAt = data.completedAt;
    job.result = data.result;
    job.webhookSent = data.webhookSent ?? false;
    job.webhookDeliveryStatus = data.webhookDeliveryStatus;
    job.webhookDeliveryError = data.webhookDeliveryError;
    job.error = data.error;
    return job;
  }

  private generateId(): string {
    return `job_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
  }

  private calculateExpiry(): string {
    // Default expiry: 24 hours from creation
    const expiry = new Date();
    expiry.setHours(expiry.getHours() + 24);
    return expiry.toISOString();
  }
}

export interface CreateJobData {
  id?: string;
  type: JobType;
  status?: JobStatus;
  parameters?: JobParameters;
  /** Generic metadata for jobs that don't fit standard parameters */
  metadata?: Record<string, unknown>;
  webhookUrl?: string;
  webhookSecret?: string;
  expiresAt?: string;
  /** When a job read back from its file was made; now when absent. */
  createdAt?: string;
}

/**
 * API request/response types
 */
export interface CreateExportJobRequest {
  graphId: string;
  /** `json` when it is left out. */
  format?: ExportFileFormat;
  scope: 'full' | 'filtered';
  filters?: ExportFilters;
  includeProvenance?: boolean;
  webhook?: string;
  /** What to sign the webhook with; the server makes one when it is left out. */
  webhookSecret?: string;
  /** Pin the export to a committed version; absent means the head. */
  version?: number;
  /**
   * Embed the entity each cross-graph reference points at (Req 4.4).
   *
   * Off by default: embedding copies another graph's data into the file the
   * caller downloads, so it has to be asked for deliberately.
   */
  embedReferences?: boolean;
  /**
   * The id of the API key that asked for the export. The route fills it in;
   * a job re-checks that key's access when it runs.
   */
  requestedBy?: string;
}

export interface CreateExportJobResponse {
  jobId: string;
  estimatedSize?: number;
  estimatedTime?: number;
  /** The secret the server made to sign this job's webhook. Shown here once, and nowhere else. */
  webhookSecret?: string;
}

/**
 * A job's result as a client is shown it: where to download the file, never
 * where it lies on the server's disk (#116: `outputPath` was the absolute path).
 */
export type PublicJobResult = Omit<JobResult, 'outputPath'> & { downloadUrl?: string };

/** A job's result with its file's download URL in place of the file's path, for a response or a webhook. */
export function publicJobResult(job: { id: string; result?: JobResult }): PublicJobResult | undefined {
  if (!job.result) return undefined;
  const { outputPath, ...rest } = job.result;
  return outputPath ? { ...rest, downloadUrl: `/api/export/jobs/${encodeURIComponent(job.id)}/download` } : rest;
}

export interface JobStatusResponse {
  id: string;
  type: JobType;
  status: JobStatus;
  progress: number;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  result?: PublicJobResult;
  error?: string;
  /** How the job's webhook went; `pending` until its delivery has ended. Absent when it has none. */
  webhookDeliveryStatus?: WebhookDeliveryStatus | 'pending';
  /** Why the webhook was not delivered. */
  webhookDeliveryError?: string;
}

/**
 * A job as a client is shown it. The webhook's URL is left out: it can hold a
 * token of its own. A cancelled job sends no webhook, so it has no outcome.
 */
export function jobStatusResponse(job: AsyncJob): JobStatusResponse {
  return {
    id: job.id,
    type: job.type,
    status: job.status,
    progress: job.progress,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    completedAt: job.completedAt,
    result: publicJobResult(job),
    error: job.error,
    ...(job.webhookUrl && (job.webhookDeliveryStatus || job.status !== 'cancelled')
      ? {
          webhookDeliveryStatus: job.webhookDeliveryStatus ?? (job.webhookSent ? 'delivered' : 'pending'),
          webhookDeliveryError: job.webhookDeliveryError,
        }
      : {}),
  };
}
