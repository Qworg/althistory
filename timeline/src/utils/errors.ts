/**
 * Base error class for the application
 */
export abstract class AppError extends Error {
  abstract readonly statusCode: number;
  abstract readonly isOperational: boolean;

  constructor(
    message: string,
    public readonly cause?: Error
  ) {
    super(message);
    this.name = this.constructor.name;

    // Maintains proper stack trace for where our error was thrown
    Error.captureStackTrace(this, this.constructor);
  }
}

/**
 * Temporal constraint violation error
 */
export class TemporalConstraintError extends AppError {
  readonly statusCode = 400;
  readonly isOperational = true;

  constructor(
    message: string,
    public readonly eventId?: string,
    public readonly arcId?: string,
    public readonly eventTime?: Date,
    public readonly arcBounds?: { start: Date; end: Date }
  ) {
    super(message);
  }
}

/**
 * Causal paradox error
 */
export class CausalParadoxError extends AppError {
  readonly statusCode = 400;
  readonly isOperational = true;

  constructor(
    message: string,
    public readonly causeId?: string,
    public readonly effectId?: string,
    public readonly causeTime?: Date,
    public readonly effectTime?: Date
  ) {
    super(message);
  }
}

/**
 * Validation error for invalid input data
 */
export class ValidationError extends AppError {
  readonly statusCode = 400;
  readonly isOperational = true;

  constructor(
    message: string,
    public readonly field?: string,
    public readonly value?: unknown,
    public readonly validationErrors?: string[]
  ) {
    super(message);
  }
}

/**
 * Build a model, reporting what its constructor refuses as the data error it
 * is. The models (`Event`, `Arc`) throw a plain `Error` ("Event validation
 * failed: ..."); a repository that let it through made a rebuild of the live
 * store from a head holding such a row fail outright instead of skipping it.
 */
export function buildModel<T>(build: () => T): T {
  try {
    return build();
  } catch (error) {
    if (error instanceof AppError || !(error instanceof Error)) throw error;
    throw Object.assign(new ValidationError(error.message), { cause: error });
  }
}

/**
 * Resource not found error
 */
export class NotFoundError extends AppError {
  readonly statusCode = 404;
  readonly isOperational = true;

  constructor(
    message: string,
    public readonly resourceType?: string,
    public readonly resourceId?: string
  ) {
    super(message);
  }
}

/**
 * The machine-readable `code` of an application error: the class's own
 * `code` when it names one (`SimulationRecordError` is
 * `SIMULATION_NOT_RECORDED`, `GraphRepairFailedError` `GRAPH_REPAIR_FAILED`),
 * else its class name in upper snake case without the `Error`
 * (`NotFoundError` is `NOT_FOUND`, `CausalParadoxError` `CAUSAL_PARADOX`, as
 * the batch routes already name it), except that a `ValidationError` is
 * `VALIDATION_ERROR`, as there. Every error the handler answers carries one
 * (#116), and the CLI exits with the same in either engine, so a client can
 * branch on it rather than on the wording of `message`.
 */
export function errorCodeOf(error: AppError): string {
  if (error instanceof ValidationError) return 'VALIDATION_ERROR';
  // A class that names its own code (`SIMULATION_NOT_RECORDED`) is answered with it.
  const own = (error as { code?: unknown }).code;
  if (typeof own === 'string' && own) return own;
  return error.constructor.name
    .replace(/Error$/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toUpperCase();
}

/**
 * A documented route whose work is not built (#83). It answers 501 rather
 * than `success: true` with empty data a client would take for a real answer;
 * the OpenAPI document marks the operation `x-not-implemented`.
 */
export class NotImplementedError extends AppError {
  readonly statusCode = 501;
  readonly isOperational = true;

  constructor(
    public readonly feature: string,
    message?: string
  ) {
    super(message ?? `${feature} is not implemented`);
  }
}

/**
 * A graph that a copy is still filling (#47). It is not listed and cannot be
 * opened, read or written until the copy completes; a copy that fails or is
 * cancelled is removed instead.
 */
export class GraphBeingCopiedError extends AppError {
  readonly statusCode = 409;
  readonly isOperational = true;

  constructor(public readonly graphId: string) {
    super(`Graph '${graphId}' is still being copied; it can be used once the copy completes`);
  }
}

/**
 * A change of a graph's calendar that needs the caller to choose (#177):
 * `CALENDAR_CHANGES_DATES`, dates would read differently and that was not
 * confirmed; or `CALENDAR_DATES_NOT_KEPT`, the dates were to be kept as
 * written and the new calendar cannot. Nothing was changed. `report` is what
 * a dry run answers (`CalendarChangeReport`).
 */
export class CalendarChangeError extends AppError {
  readonly statusCode = 409;
  readonly isOperational = true;

  constructor(
    public readonly code: 'CALENDAR_CHANGES_DATES' | 'CALENDAR_DATES_NOT_KEPT',
    message: string,
    public readonly report: object
  ) {
    super(message);
  }
}

/**
 * A merge of two graphs of which one has moved its dates with its calendar
 * since they were the same: a moment of one is another date in the other. The
 * details name the graph to give the other's calendar to first.
 */
export class MergeCalendarError extends AppError {
  readonly statusCode = 409;
  readonly isOperational = true;
  readonly code = 'MERGE_CALENDARS_DIFFER';

  constructor(
    message: string,
    public readonly report: {
      moved: Array<'target' | 'source'>;
      calendarFrom: string;
      giveCalendarTo: string;
      /** What that change is to keep. */
      keepDates: 'written' | 'moments';
    }
  ) {
    super(message);
  }
}

/** An `Idempotency-Key` that was sent before, with another request or for a branch that has been deleted since. */
export class IdempotencyKeyReusedError extends AppError {
  readonly statusCode = 409;
  readonly isOperational = true;

  constructor(
    message: string,
    /** The branch the key made, as it is now. */
    public readonly branch: { id: string; name: string; deleted: boolean }
  ) {
    super(message);
  }
}

/** A restore, or a permanent deletion, asked of a graph that is not deleted. */
export class GraphNotDeletedError extends AppError {
  readonly statusCode = 409;
  readonly isOperational = true;

  constructor(
    public readonly graphId: string,
    asked: 'restored' | 'permanently deleted'
  ) {
    super(
      asked === 'restored'
        ? 'The graph is not deleted: there is nothing to restore'
        : 'Only a deleted graph can be permanently deleted: delete it first with DELETE /api/graphs/:id'
    );
  }
}

/** A permanent deletion asked of a graph that something is still reading whole. Nothing was removed. */
export class GraphInUseError extends AppError {
  readonly statusCode = 409;
  readonly isOperational = true;

  constructor(
    public readonly graphId: string,
    public readonly use: 'copy' | 'export' | 'branch' | 'merge' | 'read' | 'collection'
  ) {
    super(
      {
        copy: 'The graph is being copied.',
        export: 'The graph is being exported.',
        branch: 'A branch of the graph is being made.',
        merge: 'The graph is being merged or compared.',
        read: 'The graph is being read.',
        collection: 'Files of the graph that nothing uses are being removed.',
      }[use] + ' It can be permanently deleted once that is done. Nothing was removed.'
    );
  }
}

/** Entity ids by kind, as a simulation error reports them. */
export interface SimulationEntityIds {
  events: string[];
  relationships: string[];
}

/**
 * A simulation milestone or link was written but could not be recorded as a
 * version; the run stopped there. A server fault (500), but reported with what
 * happened: which step, what the run wrote and versioned before it (`kept`),
 * what it undid because it could not be versioned (`undone`), and anything it
 * could neither version nor undo (`notVersioned`: in the live store only).
 */
export class SimulationRecordError extends AppError {
  readonly statusCode = 500;
  readonly isOperational = true;
  readonly code = 'SIMULATION_NOT_RECORDED';

  constructor(
    message: string,
    public readonly step: number,
    public readonly kept: SimulationEntityIds,
    public readonly undone: SimulationEntityIds,
    public readonly notVersioned: SimulationEntityIds,
    cause?: Error
  ) {
    super(message, cause);
  }
}

/**
 * The startup repair of a graph's live store failed in this process, so its
 * store may be stale: writes to it are refused until the app is restarted
 * (and the repair runs again); reads go on. The log says why it failed.
 */
export class GraphRepairFailedError extends AppError {
  readonly statusCode = 503;
  readonly isOperational = true;
  readonly code = 'GRAPH_REPAIR_FAILED';
  /** Reaches the client as it is through a repository's wrapping `catch` (see `rethrowCancellation`). */
  readonly passThrough = true;

  constructor(
    public readonly graphId: string,
    message = `Graph '${graphId}' cannot be written to: its live store could not be repaired at startup and may be stale ` +
      '(the server log says why, under "Could not check or rebuild a live store at startup"). Reads still work; ' +
      'fix the cause and restart the app, which repairs it again.'
  ) {
    super(message);
  }
}

/**
 * Another write (an import, a merge, a long batch) held the graph for longer
 * than a request waits for its turn (`withGraphWrite`). Nothing was saved.
 */
export class GraphBusyError extends AppError {
  readonly statusCode = 503;
  readonly isOperational = true;
  readonly code = 'GRAPH_BUSY';
  readonly passThrough = true;

  constructor(
    public readonly graphId: string,
    /** Sent as `Retry-After`. */
    public readonly retryAfterSeconds: number
  ) {
    super('The graph is busy with another change. Nothing was saved. Try again in a few seconds.');
  }
}

/**
 * A write gives a date as an instant (ISO 8601) that was read with calendars
 * the graph no longer has (#177): in the calendars it has now, the instant may
 * be another date than the person meant. Nothing was saved.
 */
export class CalendarChangedError extends AppError {
  readonly statusCode = 409;
  readonly isOperational = true;
  readonly code = 'CALENDAR_CHANGED';
  readonly passThrough = true;

  constructor(
    public readonly graphId: string,
    message?: string,
    /** The dates that cannot be read in the graph's calendars, when it is known which. */
    public readonly dates?: readonly object[]
  ) {
    super(
      message ??
        "The graph's calendar has changed since this date was read, so it could now name another day. " +
          'Nothing was saved. Check the date and try again.'
    );
  }
}

/**
 * The branch an Idempotency-Key asks for is still being made by an earlier
 * request with that key: nobody can say yet how it ends (#171). Not a timeout:
 * a 408 says nothing was made.
 */
export class BranchInProgressError extends AppError {
  readonly statusCode = 503;
  readonly isOperational = true;
  readonly code = 'BRANCH_IN_PROGRESS';
  readonly passThrough = true;

  constructor(
    /** Sent as `Retry-After`. */
    public readonly retryAfterSeconds: number
  ) {
    super('The branch is still being made. Send the same request again to get it; no second one is made.');
  }
}

/** A collection of a graph's unused objects takes longer than a request waits for it. It goes on. */
export class CollectionInProgressError extends AppError {
  readonly statusCode = 503;
  readonly isOperational = true;
  readonly code = 'COLLECTION_IN_PROGRESS';

  constructor(
    /** Sent as `Retry-After`. */
    public readonly retryAfterSeconds: number
  ) {
    super(
      'The collection is still running, and the graph can be used meanwhile. Send the same request again to wait for ' +
        'its result; no second one is started while it runs.'
    );
  }
}

/**
 * A cloud graph's live data is being rebuilt from its version head, and the
 * last attempt in this process failed (#87): it may be half cleared, so it is
 * not served until a rebuild succeeds. Each request after a short wait tries
 * again; the server log says why the last one failed.
 */
export class LiveStoreRebuildPendingError extends AppError {
  readonly statusCode = 503;
  readonly isOperational = true;
  readonly code = 'LIVE_STORE_REBUILD_PENDING';
  /** Reaches the client as it is through a repository's wrapping `catch` (see `rethrowCancellation`). */
  readonly passThrough = true;

  /**
   * `stopped`: the rebuild has failed so many times in a row that it is no
   * longer retried on its own (see `LiveStoreSyncService`); what repairs the
   * graph is a new head -- a rollback or a re-import -- or a restart.
   */
  constructor(
    public readonly graphId: string,
    public readonly stopped = false
  ) {
    super(
      stopped
        ? `Graph '${graphId}' is unavailable: rebuilding its live data from its version head failed repeatedly and is ` +
            'no longer retried (the server log says why). Rolling the graph back to an earlier version ' +
            `(POST /api/graphs/${graphId}/rollback/:version) or re-importing it (POST /api/import with mode "replace") ` +
            'will repair it; a restart of the server tries the rebuild again.'
        : `Graph '${graphId}' is unavailable: rebuilding its live data from its version head failed and is being retried ` +
            '(the server log says why). Try again shortly.'
    );
  }
}

/**
 * An upstream service (Wikipedia, Wikidata) refused or failed a request the
 * server made on the caller's behalf. 503 when it is limiting load, so the
 * client knows to wait rather than to fix its request; 502 otherwise.
 */
export class UpstreamServiceError extends AppError {
  readonly isOperational = true;

  constructor(
    message: string,
    public readonly statusCode: 502 | 503,
    public readonly service: string,
    public readonly upstreamStatus: number,
    public readonly retryAfterSeconds?: number,
    cause?: Error
  ) {
    super(message, cause);
  }
}

/**
 * Database operation error
 */
export class DatabaseError extends AppError {
  readonly statusCode = 500;
  readonly isOperational = true;

  constructor(
    message: string,
    public readonly operation?: string,
    cause?: Error
  ) {
    super(message, cause);
  }
}

/**
 * Performance constraint error (queries taking too long)
 */
export class PerformanceError extends AppError {
  readonly statusCode = 408;
  readonly isOperational = true;

  constructor(
    message: string,
    public readonly operation?: string,
    public readonly duration?: number,
    public readonly threshold?: number
  ) {
    super(message);
  }
}

/**
 * Integrity constraint error
 */
export class IntegrityError extends AppError {
  readonly statusCode = 409;
  readonly isOperational = true;

  constructor(
    message: string,
    public readonly constraintType?: string,
    public readonly violatedConstraint?: string
  ) {
    super(message);
  }
}

/**
 * Configuration error
 */
export class ConfigurationError extends AppError {
  readonly statusCode = 500;
  readonly isOperational = false;

  constructor(
    message: string,
    public readonly configKey?: string,
    cause?: Error
  ) {
    super(message, cause);
  }
}

/**
 * A graph-scoped handler ran without a resolved graph context.
 *
 * This is a server wiring defect (the `resolveGraphContext` middleware was not
 * mounted on the route), not a client error, so it surfaces as a 500 rather
 * than a 404. `requireGraphId` is the checked accessor that turns the
 * type-level non-optional `req.graphId` promise into a loud runtime failure
 * when a route is missed.
 */
export class GraphContextError extends AppError {
  readonly statusCode = 500;
  readonly isOperational = false;

  constructor(public readonly route?: string) {
    super(
      route
        ? `Graph-scoped handler for ${route} ran without a resolved graph context`
        : 'Graph-scoped handler ran without a resolved graph context'
    );
  }
}

/**
 * Database connection error
 */
export class DatabaseConnectionError extends AppError {
  readonly statusCode = 503;
  readonly isOperational = true;

  constructor(message: string, cause?: Error) {
    super(message, cause);
  }
}

/**
 * Local storage error for file system operations
 */
export class LocalStorageError extends AppError {
  readonly statusCode = 500;
  readonly isOperational = true;

  constructor(
    message: string,
    public readonly operation?: string,
    public readonly filePath?: string,
    cause?: Error
  ) {
    super(message, cause);
  }
}

/**
 * Data corruption error for local storage
 */
export class DataCorruptionError extends AppError {
  readonly statusCode = 500;
  readonly isOperational = true;

  constructor(
    message: string,
    public readonly filePath?: string,
    public readonly corruptionType?: string,
    public readonly expectedChecksum?: string,
    public readonly actualChecksum?: string,
    cause?: Error
  ) {
    super(message, cause);
  }
}

/** A file that is there and could not be read: the file system's code, and the file inside the data directory. */
export interface FailedRead {
  code: string;
  file: string;
}

/**
 * What to do about damaged records of a graph as it is now, which are in the
 * way of something else.
 */
export function wayPastDamage(records: ReadonlyArray<{ type: string }>): string {
  const link = records.some(({ type }) => type === 'relationship')
    ? ' A link that the graph no longer shows is deleted by its id.'
    : '';
  return `Edit or delete ${records.length === 1 ? 'that record' : 'each of them'} on its own first: either writes past the damage.${link}`;
}

/** How many records an `UnreadableRecordsError` names. */
const NAMED_RECORDS = 20;

/**
 * A whole graph was to be read and some of its records cannot be (their files
 * are missing or damaged). Reading on without them would pass for a graph that
 * does not hold them.
 */
export class UnreadableRecordsError extends DataCorruptionError {
  readonly code = 'DATA_CORRUPTION';
  readonly passing: boolean;

  constructor(
    public readonly graphId: string,
    public readonly records: ReadonlyArray<{ type: string; id: string }>,
    {
      wayOut,
      passing = false,
      failure,
    }: {
      /** What gets the graph out of it, as a sentence. */
      wayOut?: string;
      /** Reading failed, for a reason that may pass (too many open files) or `failure`: nothing says that a file is damaged. */
      passing?: boolean;
      /** What failed, when it will not pass by itself (permissions, the disk). */
      failure?: FailedRead;
    } = {}
  ) {
    const [first] = records;
    const one = records.length === 1;
    const which = one
      ? `A record of the graph cannot be read: ${first.type} ${first.id}.`
      : `${records.length} records of the graph cannot be read (the first is ${first.type} ${first.id}).`;
    const file = one ? 'Its file' : 'A file of theirs';
    const why = failure
      ? `${file} could not be read (${failure.code}: ${failure.file}), though it may be whole: ` +
        `see to its permissions or the disk and try again. Deleting ${one ? 'the record' : 'each record'} on its own works without it.`
      : passing
        ? `${file} could not be read just now: try again.`
        : `${one ? 'Its file is' : 'Their files are'} missing or damaged.`;
    super([which, why, ...(wayOut ? [wayOut] : [])].join(' '));
    this.passing = passing;
  }
}

/**
 * Insufficient storage space error
 */
export class InsufficientStorageError extends AppError {
  readonly statusCode = 507;
  readonly isOperational = true;

  constructor(
    message: string,
    public readonly requiredSpace?: number,
    public readonly availableSpace?: number,
    public readonly operation?: string
  ) {
    super(message);
  }
}

/**
 * Local execution mode configuration error
 */
export class LocalExecutionError extends AppError {
  readonly statusCode = 500;
  readonly isOperational = true;

  constructor(
    message: string,
    public readonly component?: string,
    public readonly configIssue?: string,
    cause?: Error
  ) {
    super(message, cause);
  }
}

/**
 * Migration error for data migration operations
 */
export class MigrationError extends AppError {
  readonly statusCode = 500;
  readonly isOperational = true;

  constructor(
    message: string,
    public readonly migrationType?: 'export' | 'import',
    public readonly stage?: string,
    public readonly processedCount?: number,
    public readonly totalCount?: number,
    cause?: Error
  ) {
    super(message, cause);
  }
}

/**
 * Backup operation error
 */
export class BackupError extends AppError {
  readonly statusCode = 500;
  readonly isOperational = true;

  constructor(
    message: string,
    public readonly backupPath?: string,
    public readonly operation?: 'create' | 'restore' | 'verify' | 'list' | 'delete',
    cause?: Error
  ) {
    super(message, cause);
  }
}

/**
 * Recovery operation error
 */
export class RecoveryError extends AppError {
  readonly statusCode = 500;
  readonly isOperational = true;

  constructor(
    message: string,
    public readonly recoveryType?: 'automatic' | 'manual',
    public readonly backupSource?: string,
    public readonly failedOperation?: string,
    cause?: Error
  ) {
    super(message, cause);
  }
}

/**
 * Error handler utility functions
 */
export class ErrorHandler {
  /**
   * Check if error is operational (expected) or programming error
   */
  static isOperationalError(error: Error): boolean {
    if (error instanceof AppError) {
      return error.isOperational;
    }
    return false;
  }

  /**
   * Format error for API response
   */
  static formatErrorResponse(error: Error): {
    message: string;
    statusCode: number;
    code: string;
    details?: unknown;
  } {
    if (error instanceof AppError) {
      return {
        message: error.message,
        statusCode: error.statusCode,
        code: errorCodeOf(error),
        details: this.getErrorDetails(error),
      };
    }

    // Unknown error - don't expose internal details
    return {
      message: 'Internal server error',
      statusCode: 500,
      code: 'INTERNAL_ERROR',
    };
  }

  /**
   * Get error-specific details for debugging
   */
  private static getErrorDetails(error: AppError): Record<string, unknown> | undefined {
    const details: Record<string, unknown> = {};

    if (error instanceof TemporalConstraintError) {
      details.eventId = error.eventId;
      details.arcId = error.arcId;
      details.eventTime = error.eventTime;
      details.arcBounds = error.arcBounds;
    } else if (error instanceof CausalParadoxError) {
      details.causeId = error.causeId;
      details.effectId = error.effectId;
      details.causeTime = error.causeTime;
      details.effectTime = error.effectTime;
    } else if (error instanceof ValidationError) {
      details.field = error.field;
      details.value = error.value;
      details.validationErrors = error.validationErrors;
    } else if (error instanceof NotFoundError) {
      details.resourceType = error.resourceType;
      details.resourceId = error.resourceId;
    } else if (error instanceof GraphBeingCopiedError || error instanceof GraphNotDeletedError) {
      details.graphId = error.graphId;
    } else if (error instanceof GraphInUseError) {
      details.graphId = error.graphId;
      details.use = error.use;
    } else if (error instanceof UnreadableRecordsError) {
      details.graphId = error.graphId;
      details.records = error.records.slice(0, NAMED_RECORDS);
      details.count = error.records.length;
    } else if (error instanceof CalendarChangeError || error instanceof MergeCalendarError) {
      Object.assign(details, error.report);
    } else if (error instanceof NotImplementedError) {
      details.feature = error.feature;
    } else if (error instanceof SimulationRecordError) {
      // The envelope's own code is this one too (errorCodeOf reads it); it
      // stays in the details, where clients first found it, as for
      // GraphRepairFailedError.
      details.code = error.code;
      details.step = error.step;
      details.kept = error.kept;
      details.undone = error.undone;
      details.notVersioned = error.notVersioned;
    } else if (error instanceof GraphRepairFailedError) {
      details.code = error.code;
      details.graphId = error.graphId;
    } else if (error instanceof CalendarChangedError) {
      details.graphId = error.graphId;
      if (error.dates) details.dates = error.dates;
    } else if (error instanceof GraphBusyError) {
      details.graphId = error.graphId;
      details.retryAfterSeconds = error.retryAfterSeconds;
    } else if (error instanceof IdempotencyKeyReusedError) {
      details.branch = error.branch;
    } else if (error instanceof BranchInProgressError || error instanceof CollectionInProgressError) {
      details.retryAfterSeconds = error.retryAfterSeconds;
    } else if (error instanceof LiveStoreRebuildPendingError) {
      details.code = error.code;
      details.graphId = error.graphId;
      // Whether the server still retries the rebuild, or waits for a rollback or a re-import.
      details.retrying = !error.stopped;
    } else if (error instanceof UpstreamServiceError) {
      details.service = error.service;
      details.upstreamStatus = error.upstreamStatus;
      details.retryAfterSeconds = error.retryAfterSeconds;
    } else if (error instanceof DatabaseError) {
      details.operation = error.operation;
    } else if (error instanceof PerformanceError) {
      details.operation = error.operation;
      details.duration = error.duration;
      details.threshold = error.threshold;
    } else if (error instanceof IntegrityError) {
      details.constraintType = error.constraintType;
      details.violatedConstraint = error.violatedConstraint;
    } else if (error instanceof LocalStorageError) {
      details.operation = error.operation;
      details.filePath = error.filePath;
    } else if (error instanceof DataCorruptionError) {
      details.filePath = error.filePath;
      details.corruptionType = error.corruptionType;
      details.expectedChecksum = error.expectedChecksum;
      details.actualChecksum = error.actualChecksum;
    } else if (error instanceof ConfigurationError) {
      details.configKey = error.configKey;
    } else if (error instanceof GraphContextError) {
      details.route = error.route;
    } else if (error instanceof InsufficientStorageError) {
      details.requiredSpace = error.requiredSpace;
      details.availableSpace = error.availableSpace;
      details.operation = error.operation;
    } else if (error instanceof LocalExecutionError) {
      details.component = error.component;
      details.configIssue = error.configIssue;
    } else if (error instanceof MigrationError) {
      details.migrationType = error.migrationType;
      details.stage = error.stage;
      details.processedCount = error.processedCount;
      details.totalCount = error.totalCount;
    } else if (error instanceof BackupError) {
      details.backupPath = error.backupPath;
      details.operation = error.operation;
    } else if (error instanceof RecoveryError) {
      details.recoveryType = error.recoveryType;
      details.backupSource = error.backupSource;
      details.failedOperation = error.failedOperation;
    }

    return Object.keys(details).length > 0 ? details : undefined;
  }
}
