/**
 * In-process rate limiting, snapshotted to disk and -- in cloud mode -- to
 * Redis.
 *
 * The counters live in this process. `checkLimit` and `recordRequest` only
 * touch the in-memory map; nothing reads Redis on the request path. Once every
 * `persistenceIntervalMs` (30 s by default) the whole map is written to
 * `<dataDir>/rate-limits/limits.json` (through a temporary file renamed into
 * place, so a crash mid-write leaves the previous file whole) and, when a Redis client is configured,
 * to the `althistory:rate-limits:state` key. `initialize` reads one of those
 * back, preferring Redis. Every `cleanupIntervalMs` (ten minutes) the counters
 * of keys that have stopped calling are dropped.
 *
 * That makes the state resilient to a restart, but it does **not** make it
 * shared: two replicas each keep their own counters and each overwrite the
 * whole Redis value, so they allow roughly twice the configured rate and lose
 * increments in between. Cloud mode is therefore a single replica; see
 * `CloudStateConfig`.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { RedisClientType } from 'redis';
import { RateLimitConfig, RateLimitState } from '../models/ApiKey';
import { createLogger } from '../utils/logger';

const logger = createLogger('rate-limit');

export interface RateLimitServiceConfig {
  dataDir: string;
  persistenceIntervalMs?: number;
  /**
   * How often counters whose windows have all ended (and whose request
   * history is over a day old) are dropped: ten minutes by default.
   */
  cleanupIntervalMs?: number;
  redisClient?: RedisClientType;
}

export interface RateLimitCheckResult {
  allowed: boolean;
  /** The limit in words, for a message: `60/minute`. */
  limit: string;
  /** The limit as a number, and the window it counts over (#116). */
  max?: number;
  window?: 'minute' | 'hour' | 'day';
  remaining: number;
  resetAt: number;
  retryAfter?: number;
}

export interface RateLimitHeaders {
  /** A number of requests (#116: it was `60/minute`, which no client parses). */
  'X-RateLimit-Limit': string;
  /** The window the limit counts over: `minute`, `hour` or `day`. */
  'X-RateLimit-Window'?: string;
  'X-RateLimit-Remaining': string;
  'X-RateLimit-Reset': string;
  'Retry-After'?: string;
}

interface RateLimitWindow {
  count: number;
  resetAt: number;
}

interface InternalRateLimitState {
  keyId: string;
  minute: RateLimitWindow;
  hour: RateLimitWindow;
  day: RateLimitWindow;
  /**
   * The requests counted in each clock hour of the last day, oldest first;
   * only hours with requests are kept. Absent in state saved before it was kept.
   */
  hourly?: UsageBucket[];
}

/** The requests a key made in one clock hour (UTC) starting at `start` (epoch ms). */
export interface UsageBucket {
  start: number;
  count: number;
}

const HOUR_MS = 60 * 60 * 1000;
/** How many hours of request history each key keeps (Req 20.4). */
export const USAGE_HISTORY_HOURS = 24;

/** The hours of history still kept at `now`: those that started after this. */
function historyCutoff(now: number): number {
  return Math.floor(now / HOUR_MS) * HOUR_MS - USAGE_HISTORY_HOURS * HOUR_MS;
}

/** Whether a saved state still has a window running, or history worth keeping. */
function stillUseful(state: InternalRateLimitState, now: number): boolean {
  return (
    state.minute.resetAt > now ||
    state.hour.resetAt > now ||
    state.day.resetAt > now ||
    (state.hourly ?? []).some((bucket) => bucket.start > historyCutoff(now))
  );
}

/**
 * Service for tracking and enforcing rate limits
 */
/**
 * Service for tracking and enforcing rate limits
 */
export function currentUsageWindow(
  window: { count: number; resetAt: number | null },
  now: number = Date.now()
): { count: number; resetAt: number | null } {
  if (window.resetAt === null || window.resetAt <= now) {
    return { count: 0, resetAt: null };
  }
  return { count: window.count, resetAt: window.resetAt };
}

/**
 * Service for tracking and enforcing rate limits
 */
export class RateLimitService {
  private readonly dataDir: string;
  private readonly limitsDir: string;
  private readonly limitsFilePath: string;
  private readonly persistenceIntervalMs: number;
  private readonly redisClient?: RedisClientType;
  private limits: Map<string, InternalRateLimitState> = new Map();
  private readonly cleanupIntervalMs: number;
  private persistenceInterval?: NodeJS.Timeout;
  private cleanupInterval?: NodeJS.Timeout;
  /** Counts the writes begun, so an older one never renames over a newer. */
  private writeGeneration = 0;
  /**
   * Interval writes begun and not yet ended. Each clears `dirty` when it takes
   * its snapshot, so `stop()` reads this too: a write still in flight when the
   * process stops might never land, and the final write must not be skipped.
   */
  private writesInFlight = 0;
  private initialized = false;
  private dirty = false;

  constructor(config: RateLimitServiceConfig) {
    this.dataDir = config.dataDir;
    this.limitsDir = path.join(config.dataDir, 'rate-limits');
    this.limitsFilePath = path.join(this.limitsDir, 'limits.json');
    this.persistenceIntervalMs = config.persistenceIntervalMs || 30000; // 30 seconds default
    this.cleanupIntervalMs = config.cleanupIntervalMs || 10 * 60 * 1000;
    this.redisClient = config.redisClient;
  }

  /**
   * Initialize the service
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    // Ensure rate-limits directory exists
    await fs.promises.mkdir(this.limitsDir, { recursive: true });

    // A write cut short by a crash leaves its temporary file behind. Nothing
    // of this process has written yet, so every one there is such a leftover.
    await this.removeLeftoverTempFiles();

    // Load existing rate limit state from disk
    await this.loadState();

    // Start persistence interval
    this.persistenceInterval = setInterval(() => {
      this.persistState().catch(console.error);
    }, this.persistenceIntervalMs);

    // Drop the counters of keys that have stopped calling (or were revoked),
    // so they leave memory and the state file. The timer never keeps the
    // process alive on its own.
    this.cleanupInterval = setInterval(() => {
      this.cleanup();
    }, this.cleanupIntervalMs);
    this.cleanupInterval.unref();

    this.initialized = true;
  }

  /**
   * Stop the service (cleanup interval)
   */
  stop(): void {
    if (this.persistenceInterval) {
      clearInterval(this.persistenceInterval);
      this.persistenceInterval = undefined;
    }
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = undefined;
    }

    // Persist final state synchronously
    this.persistStateSync();
  }

  /**
   * Check if a request should be allowed based on rate limits
   */
  checkLimit(keyId: string, config: RateLimitConfig): RateLimitCheckResult {
    const now = Date.now();
    const state = this.getOrCreateState(keyId);

    // Reset windows if expired
    this.resetExpiredWindows(state, now);

    // Check limits in order of strictness (minute first)
    const windows: Array<{
      name: 'minute' | 'hour' | 'day';
      window: RateLimitWindow;
      limit: number;
    }> = [
      { name: 'minute', window: state.minute, limit: config.requestsPerMinute },
      { name: 'hour', window: state.hour, limit: config.requestsPerHour },
      { name: 'day', window: state.day, limit: config.requestsPerDay },
    ];

    for (const { name, window, limit } of windows) {
      if (window.count >= limit) {
        const retryAfter = Math.ceil((window.resetAt - now) / 1000);
        return {
          allowed: false,
          limit: `${limit}/${name}`,
          max: limit,
          window: name,
          remaining: 0,
          resetAt: window.resetAt,
          retryAfter: Math.max(1, retryAfter),
        };
      }
    }

    // Find most restrictive limit for response headers
    const minuteRemaining = config.requestsPerMinute - state.minute.count;

    return {
      allowed: true,
      limit: `${config.requestsPerMinute}/minute`,
      max: config.requestsPerMinute,
      window: 'minute',
      remaining: minuteRemaining,
      resetAt: state.minute.resetAt,
    };
  }

  /**
   * Record a request for rate limiting
   */
  recordRequest(keyId: string, config: RateLimitConfig): RateLimitCheckResult {
    const checkResult = this.checkLimit(keyId, config);

    if (!checkResult.allowed) {
      return checkResult;
    }

    const now = Date.now();
    const state = this.getOrCreateState(keyId);

    // Reset windows if expired
    this.resetExpiredWindows(state, now);

    // Increment counters
    state.minute.count++;
    state.hour.count++;
    state.day.count++;
    this.recordHistory(state, now);

    this.dirty = true;

    // Log warning if approaching limits
    this.checkLimitWarnings(keyId, state, config);

    // Return updated remaining count
    return {
      allowed: true,
      limit: `${config.requestsPerMinute}/minute`,
      max: config.requestsPerMinute,
      window: 'minute',
      remaining: config.requestsPerMinute - state.minute.count,
      resetAt: state.minute.resetAt,
    };
  }

  /**
   * Get rate limit headers for response
   */
  getHeaders(result: RateLimitCheckResult): RateLimitHeaders {
    // The count alone, so a client can parse it; the window in its own header.
    const [count, window] = result.limit.split('/');
    const headers: RateLimitHeaders = {
      'X-RateLimit-Limit': String(result.max ?? count),
      'X-RateLimit-Remaining': String(Math.max(0, result.remaining)),
      'X-RateLimit-Reset': String(Math.floor(result.resetAt / 1000)),
    };

    const named = result.window ?? window;
    if (named) {
      headers['X-RateLimit-Window'] = named;
    }
    if (result.retryAfter !== undefined) {
      headers['Retry-After'] = String(result.retryAfter);
    }

    return headers;
  }

  /**
   * Get current rate limit state for a key.
   *
   * A window that has already reset reports a count of zero, whatever it
   * held before: the windows are only cleared when the key itself makes a
   * request, so the stored count of an idle key would otherwise keep
   * reporting the usage of a window that is long gone.
   */
  getState(keyId: string): RateLimitState | null {
    const state = this.limits.get(keyId);
    if (!state) return null;

    const now = Date.now();

    return {
      keyId: state.keyId,
      minute: currentUsageWindow(state.minute, now),
      hour: currentUsageWindow(state.hour, now),
      day: currentUsageWindow(state.day, now),
    };
  }

  /**
   * The requests a key made in each of the last `USAGE_HISTORY_HOURS` clock
   * hours, oldest first, the current hour last; an hour with none reads zero
   * (Req 20.4: requests over time).
   */
  getHistory(keyId: string, now: number = Date.now()): UsageBucket[] {
    const kept = new Map((this.limits.get(keyId)?.hourly ?? []).map((bucket) => [bucket.start, bucket.count]));
    const current = Math.floor(now / HOUR_MS) * HOUR_MS;
    const buckets: UsageBucket[] = [];
    for (let hour = USAGE_HISTORY_HOURS - 1; hour >= 0; hour--) {
      const start = current - hour * HOUR_MS;
      buckets.push({ start, count: kept.get(start) ?? 0 });
    }
    return buckets;
  }

  /**
   * Reset rate limits for a key
   */
  resetLimits(keyId: string): void {
    this.limits.delete(keyId);
    this.dirty = true;
  }

  /**
   * Get statistics about rate limiting
   */
  getStats(): RateLimitStats {
    const states = Array.from(this.limits.values());
    const now = Date.now();

    let activeKeys = 0;
    let totalRequestsMinute = 0;
    let totalRequestsHour = 0;
    let totalRequestsDay = 0;

    for (const state of states) {
      const isActive = state.minute.resetAt > now || state.hour.resetAt > now || state.day.resetAt > now;

      if (isActive) {
        activeKeys++;
        if (state.minute.resetAt > now) totalRequestsMinute += state.minute.count;
        if (state.hour.resetAt > now) totalRequestsHour += state.hour.count;
        if (state.day.resetAt > now) totalRequestsDay += state.day.count;
      }
    }

    return {
      trackedKeys: this.limits.size,
      activeKeys,
      totalRequestsMinute,
      totalRequestsHour,
      totalRequestsDay,
    };
  }

  /**
   * Cleanup expired state entries
   */
  cleanup(): number {
    const now = Date.now();
    let cleaned = 0;

    for (const [keyId, state] of this.limits.entries()) {
      // Remove once every window has expired and its history is a day old
      if (!stillUseful(state, now)) {
        this.limits.delete(keyId);
        cleaned++;
      }
    }

    if (cleaned > 0) {
      this.dirty = true;
    }

    return cleaned;
  }

  // Private methods

  private getOrCreateState(keyId: string): InternalRateLimitState {
    let state = this.limits.get(keyId);

    if (!state) {
      const now = Date.now();
      state = {
        keyId,
        minute: { count: 0, resetAt: now + 60 * 1000 },
        hour: { count: 0, resetAt: now + 60 * 60 * 1000 },
        day: { count: 0, resetAt: now + 24 * 60 * 60 * 1000 },
      };
      this.limits.set(keyId, state);
      this.dirty = true;
    }

    return state;
  }

  /** Count a request in its clock hour, letting go of the hours older than a day. */
  private recordHistory(state: InternalRateLimitState, now: number): void {
    const start = Math.floor(now / HOUR_MS) * HOUR_MS;
    const cutoff = historyCutoff(now);
    const buckets = (state.hourly ?? []).filter((bucket) => bucket.start > cutoff);
    // The hour's bucket wherever it is: after the clock steps back, the
    // current hour is no longer the last one.
    const bucket = buckets.find((candidate) => candidate.start === start);
    if (bucket) bucket.count++;
    else {
      buckets.push({ start, count: 1 });
      buckets.sort((a, b) => a.start - b.start);
    }
    state.hourly = buckets;
  }

  private resetExpiredWindows(state: InternalRateLimitState, now: number): void {
    if (state.minute.resetAt <= now) {
      state.minute = { count: 0, resetAt: now + 60 * 1000 };
      this.dirty = true;
    }

    if (state.hour.resetAt <= now) {
      state.hour = { count: 0, resetAt: now + 60 * 60 * 1000 };
      this.dirty = true;
    }

    if (state.day.resetAt <= now) {
      state.day = { count: 0, resetAt: now + 24 * 60 * 60 * 1000 };
      this.dirty = true;
    }
  }

  private checkLimitWarnings(keyId: string, state: InternalRateLimitState, config: RateLimitConfig): void {
    const warningThreshold = 0.8; // Warn at 80% usage

    if (state.minute.count >= config.requestsPerMinute * warningThreshold) {
      logger.warn(
        `[RateLimit] Key ${keyId.substring(0, 8)}... approaching minute limit: ${state.minute.count}/${config.requestsPerMinute}`
      );
    }

    if (state.hour.count >= config.requestsPerHour * warningThreshold) {
      logger.warn(
        `[RateLimit] Key ${keyId.substring(0, 8)}... approaching hour limit: ${state.hour.count}/${config.requestsPerHour}`
      );
    }

    if (state.day.count >= config.requestsPerDay * warningThreshold) {
      logger.warn(
        `[RateLimit] Key ${keyId.substring(0, 8)}... approaching day limit: ${state.day.count}/${config.requestsPerDay}`
      );
    }
  }

  private async loadState(): Promise<void> {
    if (this.redisClient && this.redisClient.isOpen) {
      try {
        const redisData = await this.redisClient.get('althistory:rate-limits:state');
        if (redisData) {
          const parsed = JSON.parse(redisData) as InternalRateLimitState[];
          const now = Date.now();
          for (const state of parsed) {
            if (stillUseful(state, now)) {
              this.limits.set(state.keyId, state);
            }
          }
          return;
        }
      } catch (err) {
        console.warn('Could not load rate limits from Redis, falling back to disk:', err);
      }
    }

    try {
      const content = await fs.promises.readFile(this.limitsFilePath, 'utf8');
      const data = JSON.parse(content) as InternalRateLimitState[];

      const now = Date.now();
      for (const state of data) {
        // Only load state that hasn't fully expired
        if (stillUseful(state, now)) {
          this.limits.set(state.keyId, state);
        }
      }
    } catch (err) {
      // File may not exist yet
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }
  }

  /**
   * Where a write goes before it is renamed over the state file, so a crash or
   * a full disk mid-write leaves the previous file rather than a truncated one
   * that the next start could not read.
   */
  private tempPath(generation: number): string {
    return `${this.limitsFilePath}.${process.pid}.${generation}.tmp`;
  }

  /** Remove the `limits.json.*.tmp` files writes cut short by a crash left behind. */
  private async removeLeftoverTempFiles(): Promise<void> {
    const prefix = `${path.basename(this.limitsFilePath)}.`;
    const names = await fs.promises.readdir(this.limitsDir).catch(() => [] as string[]);
    await Promise.all(
      names
        .filter((name) => name.startsWith(prefix) && name.endsWith('.tmp'))
        .map((name) => fs.promises.rm(path.join(this.limitsDir, name), { force: true }).catch(() => undefined))
    );
  }

  private async persistState(): Promise<void> {
    if (!this.dirty) return;
    this.writesInFlight++;
    try {
      await this.writeState();
    } finally {
      this.writesInFlight--;
    }
  }

  private async writeState(): Promise<void> {
    const states = Array.from(this.limits.values());
    const generation = ++this.writeGeneration;
    // Cleared now, so a request counted while the write is under way marks
    // the state dirty again for the next tick.
    this.dirty = false;

    if (this.redisClient && this.redisClient.isOpen) {
      try {
        await this.redisClient.set('althistory:rate-limits:state', JSON.stringify(states), {
          EX: 86400, // 24-hour expiration
        });
      } catch (err) {
        console.error('Failed to sync rate limits to Redis:', err);
      }
    }

    const tempPath = this.tempPath(generation);
    try {
      await fs.promises.writeFile(tempPath, JSON.stringify(states, null, 2), 'utf8');
      // A newer write (another tick, or stop()'s final one) has begun since
      // this one did: let it win rather than put back older counters.
      if (generation !== this.writeGeneration) {
        await fs.promises.rm(tempPath, { force: true });
        return;
      }
      await fs.promises.rename(tempPath, this.limitsFilePath);
    } catch (error) {
      this.dirty = true;
      await fs.promises.rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private persistStateSync(): void {
    // An interval write still in flight cleared `dirty` but may never land
    // once the process stops: write now, and it bows out (see `writeState`).
    if (!this.dirty && this.writesInFlight === 0) return;

    const tempPath = this.tempPath(++this.writeGeneration);
    try {
      const states = Array.from(this.limits.values());
      fs.writeFileSync(tempPath, JSON.stringify(states, null, 2), 'utf8');
      fs.renameSync(tempPath, this.limitsFilePath);
      this.dirty = false;
    } catch (err) {
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {
        // Nothing more to do: the previous state file is still whole.
      }
      console.error('Failed to persist rate limit state:', err);
    }
  }
}

export interface RateLimitStats {
  trackedKeys: number;
  activeKeys: number;
  totalRequestsMinute: number;
  totalRequestsHour: number;
  totalRequestsDay: number;
}
