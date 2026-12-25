/**
 * Structured Logger utility for consistent logging across the application.
 *
 * Features:
 * - Structured JSON output for production
 * - Human-readable output for development
 * - Log levels: debug, info, warn, error
 * - Context support for adding metadata
 * - Child loggers for component-specific logging
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogContext {
  [key: string]: unknown;
}

export interface LogEntry {
  level: LogLevel;
  message: string;
  timestamp: string;
  context?: LogContext;
  error?: {
    name: string;
    message: string;
    stack?: string;
  };
}

export interface ILogger {
  debug(message: string, context?: LogContext): void;
  info(message: string, context?: LogContext): void;
  warn(message: string, context?: LogContext): void;
  error(message: string, error?: Error | unknown, context?: LogContext): void;
  child(defaultContext: LogContext): ILogger;
}

/**
 * Logger configuration options
 */
export interface LoggerOptions {
  /** Minimum log level to output (default: LOG_LEVEL, then info) */
  minLevel?: LogLevel;
  /** Use JSON format for output (default: based on NODE_ENV) */
  jsonFormat?: boolean;
  /** Default context to include in all log entries */
  defaultContext?: LogContext;
  /** Custom output function (defaults to console) */
  output?: (entry: LogEntry) => void;
}

const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

/** `LOG_LEVEL`, in any case. Blank or not a level counts as `info`. */
function levelFromEnvironment(): LogLevel {
  const value = process.env.LOG_LEVEL?.trim().toLowerCase() ?? '';
  return Object.prototype.hasOwnProperty.call(LOG_LEVEL_PRIORITY, value) ? (value as LogLevel) : 'info';
}

/**
 * Structured Logger implementation
 */
export class Logger implements ILogger {
  /**
   * Undefined follows the environment, read at each entry: loggers are made
   * while modules load, which can be before `.env.local` has been read.
   */
  private readonly minLevel?: LogLevel;
  private readonly jsonFormat?: boolean;
  private readonly defaultContext: LogContext;
  private readonly output: (entry: LogEntry) => void;

  constructor(options: LoggerOptions = {}) {
    this.minLevel = options.minLevel;
    this.jsonFormat = options.jsonFormat;
    this.defaultContext = options.defaultContext ?? {};
    this.output = options.output ?? this.defaultOutput.bind(this);
  }

  /**
   * Log a debug message
   */
  debug(message: string, context?: LogContext): void {
    this.log('debug', message, context);
  }

  /**
   * Log an info message
   */
  info(message: string, context?: LogContext): void {
    this.log('info', message, context);
  }

  /**
   * Log a warning message
   */
  warn(message: string, context?: LogContext): void {
    this.log('warn', message, context);
  }

  /**
   * Log an error message with optional error object
   */
  error(message: string, error?: Error | unknown, context?: LogContext): void {
    const errorInfo = this.extractErrorInfo(error);
    this.log('error', message, context, errorInfo);
  }

  /**
   * Create a child logger with additional default context
   */
  child(additionalContext: LogContext): ILogger {
    return new Logger({
      minLevel: this.minLevel,
      jsonFormat: this.jsonFormat,
      defaultContext: { ...this.defaultContext, ...additionalContext },
      output: this.output,
    });
  }

  private log(level: LogLevel, message: string, context?: LogContext, error?: LogEntry['error']): void {
    if (LOG_LEVEL_PRIORITY[level] < LOG_LEVEL_PRIORITY[this.minLevel ?? levelFromEnvironment()]) {
      return;
    }

    const entry: LogEntry = {
      level,
      message,
      timestamp: new Date().toISOString(),
    };

    const mergedContext = { ...this.defaultContext, ...context };
    if (Object.keys(mergedContext).length > 0) {
      entry.context = mergedContext;
    }

    if (error) {
      entry.error = error;
    }

    this.output(boundEntry(entry));
  }

  private extractErrorInfo(error: Error | unknown): LogEntry['error'] | undefined {
    if (!error) {
      return undefined;
    }

    if (error instanceof Error) {
      return {
        name: error.name,
        message: error.message,
        stack: error.stack,
      };
    }

    // Handle non-Error objects
    if (typeof error === 'object' && error !== null) {
      const errObj = error as Record<string, unknown>;
      return {
        name: String(errObj.name ?? 'UnknownError'),
        message: String(errObj.message ?? JSON.stringify(error)),
        stack: errObj.stack ? String(errObj.stack) : undefined,
      };
    }

    return {
      name: 'UnknownError',
      message: String(error),
    };
  }

  private defaultOutput(entry: LogEntry): void {
    if (this.jsonFormat ?? process.env.NODE_ENV === 'production') {
      this.outputJson(entry);
    } else {
      this.outputHuman(entry);
    }
  }

  private outputJson(entry: LogEntry): void {
    const output = JSON.stringify(entry);
    switch (entry.level) {
      case 'error':
        console.error(output);
        break;
      case 'warn':
        console.warn(output);
        break;
      default:
        console.log(output);
    }
  }

  private outputHuman(entry: LogEntry): void {
    const levelColors: Record<LogLevel, string> = {
      debug: '\x1b[36m', // cyan
      info: '\x1b[32m', // green
      warn: '\x1b[33m', // yellow
      error: '\x1b[31m', // red
    };
    const reset = '\x1b[0m';
    const dim = '\x1b[2m';

    const levelStr = `${levelColors[entry.level]}[${entry.level.toUpperCase()}]${reset}`;
    const timeStr = `${dim}${entry.timestamp}${reset}`;

    let output = `${timeStr} ${levelStr} ${entry.message}`;

    if (entry.context && Object.keys(entry.context).length > 0) {
      output += ` ${dim}${JSON.stringify(entry.context)}${reset}`;
    }

    switch (entry.level) {
      case 'error':
        console.error(output);
        if (entry.error?.stack) {
          console.error(`${dim}${entry.error.stack}${reset}`);
        }
        break;
      case 'warn':
        console.warn(output);
        break;
      default:
        console.log(output);
    }
  }
}

/**
 * The longest string a log entry keeps, in characters.
 *
 * An error message can carry anything (a whole document, a response body), and
 * one multi-megabyte line is enough to overwhelm whatever reads the log -- it
 * froze the GitHub Actions runner outright. Each string field is cut here, not
 * the finished line, so JSON output stays valid.
 */
export const MAX_LOG_STRING_LENGTH = 8 * 1024;

function boundString(value: string): string {
  if (value.length <= MAX_LOG_STRING_LENGTH) return value;
  const omitted = value.length - MAX_LOG_STRING_LENGTH;
  return `${value.slice(0, MAX_LOG_STRING_LENGTH)}… [${omitted} more characters]`;
}

/** `ancestors` holds the objects above this one, so only a real cycle is cut. */
function boundValue(value: unknown, depth: number, ancestors: Set<object>): unknown {
  if (typeof value === 'string') return boundString(value);
  if (typeof value !== 'object' || value === null || value instanceof Date) return value;
  // Past this depth, or round a cycle, the value is not worth logging in full.
  if (depth > 8 || ancestors.has(value)) return '[omitted]';
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => boundValue(item, depth + 1, ancestors));
    const bounded: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      bounded[key] = boundValue(item, depth + 1, ancestors);
    }
    return bounded;
  } finally {
    ancestors.delete(value);
  }
}

/** The entry with every string in it cut to {@link MAX_LOG_STRING_LENGTH}. */
function boundEntry(entry: LogEntry): LogEntry {
  return boundValue(entry, 0, new Set()) as LogEntry;
}

/**
 * Default logger instance for the application
 */
export const logger = new Logger();

/**
 * Create a logger for a specific component/service
 */
export function createLogger(component: string, additionalContext?: LogContext): ILogger {
  return logger.child({ component, ...additionalContext });
}

/**
 * Silent logger for testing - suppresses all output
 */
export class SilentLogger implements ILogger {
  debug(): void {
    /* noop */
  }
  info(): void {
    /* noop */
  }
  warn(): void {
    /* noop */
  }
  error(): void {
    /* noop */
  }
  child(): ILogger {
    return this;
  }
}

/**
 * Create a silent logger instance (useful for tests)
 */
export const silentLogger = new SilentLogger();
