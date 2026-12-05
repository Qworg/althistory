/**
 * Tests for RateLimitService
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { RateLimitService, RateLimitServiceConfig } from './RateLimitService';
import { RateLimitConfig } from '../models/ApiKey';

// `fs`'s own exports cannot be spied on, so its synchronous writer is wrapped
// once here (still the real one unless a test says otherwise).
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, writeFileSync: vi.fn(actual.writeFileSync) };
});

describe('RateLimitService', () => {
  let rateLimitService: RateLimitService;
  let testDir: string;
  let config: RateLimitServiceConfig;
  const defaultRateLimit: RateLimitConfig = {
    requestsPerMinute: 60,
    requestsPerHour: 1000,
    requestsPerDay: 10000,
    batchSizeLimit: 100,
    concurrentStreams: 5,
  };

  beforeEach(async () => {
    // Create a unique temp directory for each test
    testDir = path.join(os.tmpdir(), `rate-limit-test-${Date.now()}-${Math.random().toString(36).substring(7)}`);
    await fs.promises.mkdir(testDir, { recursive: true });

    config = {
      dataDir: testDir,
      persistenceIntervalMs: 60000, // Long interval to avoid interference
    };

    // Suppress console output during tests
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    rateLimitService = new RateLimitService(config);
    await rateLimitService.initialize();
  });

  afterEach(async () => {
    rateLimitService.stop();
    vi.restoreAllMocks();

    // Cleanup test directory
    try {
      await fs.promises.rm(testDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  describe('initialize', () => {
    it('should initialize and create rate-limits directory', async () => {
      const limitsDir = path.join(testDir, 'rate-limits');
      const stat = await fs.promises.stat(limitsDir);
      expect(stat.isDirectory()).toBe(true);
    });

    it('should not re-initialize if already initialized', async () => {
      await rateLimitService.initialize();
      // Should not throw
      await expect(rateLimitService.initialize()).resolves.not.toThrow();
    });
  });

  describe('checkLimit', () => {
    it('should allow request within limits', () => {
      const result = rateLimitService.checkLimit('key-1', defaultRateLimit);
      expect(result.allowed).toBe(true);
      expect(result.remaining).toBe(60); // requestsPerMinute
    });

    it('should deny request when minute limit exceeded', () => {
      const lowLimit: RateLimitConfig = {
        requestsPerMinute: 2,
        requestsPerHour: 100,
        requestsPerDay: 1000,
        batchSizeLimit: 100,
        concurrentStreams: 5,
      };

      // Record 2 requests
      rateLimitService.recordRequest('key-limit', lowLimit);
      rateLimitService.recordRequest('key-limit', lowLimit);

      // Third request should be denied
      const result = rateLimitService.checkLimit('key-limit', lowLimit);
      expect(result.allowed).toBe(false);
      expect(result.limit).toBe('2/minute');
      expect(result.retryAfter).toBeGreaterThan(0);
    });

    it('should deny request when hour limit exceeded', () => {
      const lowLimit: RateLimitConfig = {
        requestsPerMinute: 100, // High minute limit
        requestsPerHour: 2, // Low hour limit
        requestsPerDay: 1000,
        batchSizeLimit: 100,
        concurrentStreams: 5,
      };

      // Record 2 requests
      rateLimitService.recordRequest('key-hour', lowLimit);
      rateLimitService.recordRequest('key-hour', lowLimit);

      // Third request should be denied
      const result = rateLimitService.checkLimit('key-hour', lowLimit);
      expect(result.allowed).toBe(false);
      expect(result.limit).toBe('2/hour');
    });

    it('should deny request when day limit exceeded', () => {
      const lowLimit: RateLimitConfig = {
        requestsPerMinute: 100,
        requestsPerHour: 100,
        requestsPerDay: 2,
        batchSizeLimit: 100,
        concurrentStreams: 5,
      };

      // Record 2 requests
      rateLimitService.recordRequest('key-day', lowLimit);
      rateLimitService.recordRequest('key-day', lowLimit);

      // Third request should be denied
      const result = rateLimitService.checkLimit('key-day', lowLimit);
      expect(result.allowed).toBe(false);
      expect(result.limit).toBe('2/day');
    });
  });

  describe('recordRequest', () => {
    it('should record a request and return updated remaining', () => {
      const result1 = rateLimitService.recordRequest('key-record', defaultRateLimit);
      expect(result1.allowed).toBe(true);
      expect(result1.remaining).toBe(59); // 60 - 1

      const result2 = rateLimitService.recordRequest('key-record', defaultRateLimit);
      expect(result2.allowed).toBe(true);
      expect(result2.remaining).toBe(58); // 60 - 2
    });

    it('should not record when limit exceeded', () => {
      const lowLimit: RateLimitConfig = {
        requestsPerMinute: 1,
        requestsPerHour: 100,
        requestsPerDay: 1000,
        batchSizeLimit: 100,
        concurrentStreams: 5,
      };

      // First request succeeds
      const result1 = rateLimitService.recordRequest('key-norecord', lowLimit);
      expect(result1.allowed).toBe(true);

      // Second request fails
      const result2 = rateLimitService.recordRequest('key-norecord', lowLimit);
      expect(result2.allowed).toBe(false);
    });

    it('should track separate keys independently', () => {
      const lowLimit: RateLimitConfig = {
        requestsPerMinute: 2,
        requestsPerHour: 100,
        requestsPerDay: 1000,
        batchSizeLimit: 100,
        concurrentStreams: 5,
      };

      // Record 2 requests for key-a
      rateLimitService.recordRequest('key-a', lowLimit);
      rateLimitService.recordRequest('key-a', lowLimit);

      // key-a should be limited
      const resultA = rateLimitService.checkLimit('key-a', lowLimit);
      expect(resultA.allowed).toBe(false);

      // key-b should still be allowed
      const resultB = rateLimitService.checkLimit('key-b', lowLimit);
      expect(resultB.allowed).toBe(true);
    });
  });

  describe('getHeaders', () => {
    it('should return correct headers for allowed request', () => {
      const result = rateLimitService.recordRequest('key-headers', defaultRateLimit);
      const headers = rateLimitService.getHeaders(result);

      // A number a client can parse, with its window apart (#116).
      expect(headers['X-RateLimit-Limit']).toBe('60');
      expect(headers['X-RateLimit-Window']).toBe('minute');
      expect(headers['X-RateLimit-Remaining']).toBe('59');
      expect(headers['X-RateLimit-Reset']).toBeDefined();
      expect(headers['Retry-After']).toBeUndefined();
    });

    it('should include Retry-After for denied request', () => {
      const lowLimit: RateLimitConfig = {
        requestsPerMinute: 1,
        requestsPerHour: 100,
        requestsPerDay: 1000,
        batchSizeLimit: 100,
        concurrentStreams: 5,
      };

      rateLimitService.recordRequest('key-retry', lowLimit);
      const result = rateLimitService.recordRequest('key-retry', lowLimit);
      const headers = rateLimitService.getHeaders(result);

      expect(headers['Retry-After']).toBeDefined();
      expect(parseInt(headers['Retry-After']!)).toBeGreaterThan(0);
      expect(headers['X-RateLimit-Limit']).toBe('1');
      expect(headers['X-RateLimit-Window']).toBe('minute');
    });
  });

  describe('getState', () => {
    it('should return null for unknown key', () => {
      const state = rateLimitService.getState('unknown-key');
      expect(state).toBeNull();
    });

    it('should return current state for tracked key', () => {
      rateLimitService.recordRequest('key-state', defaultRateLimit);
      const state = rateLimitService.getState('key-state');

      expect(state).not.toBeNull();
      expect(state?.keyId).toBe('key-state');
      expect(state?.minute.count).toBe(1);
      expect(state?.hour.count).toBe(1);
      expect(state?.day.count).toBe(1);
    });

    it('should report zero for a window that has already reset', () => {
      rateLimitService.recordRequest('key-expired-window', defaultRateLimit);

      const state = rateLimitService.getState('key-expired-window');
      expect(state?.minute.count).toBe(1);

      // The minute window is over. The limiter clears it when the key makes
      // its next request, which may never come -- but the state must not keep
      // reporting the usage of a window that is long gone.
      const internalState = (rateLimitService as any).limits.get('key-expired-window');
      internalState.minute.resetAt = Date.now() - 1000;

      const afterExpiry = rateLimitService.getState('key-expired-window');
      expect(afterExpiry?.minute.count).toBe(0);
      // A window that is not running has no reset time.
      expect(afterExpiry?.minute.resetAt).toBeNull();
      expect(afterExpiry?.hour.count).toBe(1);
      expect(afterExpiry?.hour.resetAt).not.toBeNull();
    });
  });

  describe('getHistory (Req 20.4)', () => {
    const HOUR = 60 * 60 * 1000;

    it('reads 24 clock hours, oldest first, with zeros for the hours without requests', () => {
      vi.useFakeTimers({ now: Date.UTC(2026, 0, 2, 10, 30) });
      try {
        rateLimitService.recordRequest('key-h', defaultRateLimit);
        vi.setSystemTime(Date.UTC(2026, 0, 2, 12, 5));
        rateLimitService.recordRequest('key-h', defaultRateLimit);
        rateLimitService.recordRequest('key-h', defaultRateLimit);

        const history = rateLimitService.getHistory('key-h', Date.now());
        expect(history).toHaveLength(24);
        expect(history[23]).toEqual({ start: Date.UTC(2026, 0, 2, 12), count: 2 });
        expect(history[22]).toEqual({ start: Date.UTC(2026, 0, 2, 11), count: 0 });
        expect(history[21]).toEqual({ start: Date.UTC(2026, 0, 2, 10), count: 1 });
        expect(history[0]!.start).toBe(Date.UTC(2026, 0, 1, 13));
      } finally {
        vi.useRealTimers();
      }
    });

    it('lets go of hours older than a day', () => {
      vi.useFakeTimers({ now: Date.UTC(2026, 0, 2, 10, 30) });
      try {
        rateLimitService.recordRequest('key-old', defaultRateLimit);
        vi.setSystemTime(Date.UTC(2026, 0, 3, 11, 0));
        expect(rateLimitService.getHistory('key-old', Date.now()).every((bucket) => bucket.count === 0)).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('counts into the hour already there when the clock steps back', () => {
      vi.useFakeTimers({ now: Date.UTC(2026, 0, 2, 12, 5) });
      try {
        rateLimitService.recordRequest('key-back', defaultRateLimit);
        vi.setSystemTime(Date.UTC(2026, 0, 2, 13, 5));
        rateLimitService.recordRequest('key-back', defaultRateLimit);
        vi.setSystemTime(Date.UTC(2026, 0, 2, 12, 30));
        rateLimitService.recordRequest('key-back', defaultRateLimit);

        expect(rateLimitService.getHistory('key-back', Date.UTC(2026, 0, 2, 13, 30)).slice(-2)).toEqual([
          { start: Date.UTC(2026, 0, 2, 12), count: 2 },
          { start: Date.UTC(2026, 0, 2, 13), count: 1 },
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('reads all zeros for a key never used', () => {
      expect(rateLimitService.getHistory('never', 30 * HOUR).map((bucket) => bucket.count)).toEqual(
        new Array(24).fill(0)
      );
    });

    it('keeps the history across a restart', async () => {
      rateLimitService.recordRequest('key-kept', defaultRateLimit);
      rateLimitService.stop();
      const reopened = new RateLimitService(config);
      await reopened.initialize();
      try {
        expect(reopened.getHistory('key-kept').at(-1)?.count).toBe(1);
      } finally {
        reopened.stop();
      }
    });
  });

  describe('resetLimits', () => {
    it('should reset limits for a key', () => {
      // Record some requests
      rateLimitService.recordRequest('key-reset', defaultRateLimit);
      rateLimitService.recordRequest('key-reset', defaultRateLimit);

      // Verify state exists
      expect(rateLimitService.getState('key-reset')).not.toBeNull();

      // Reset
      rateLimitService.resetLimits('key-reset');

      // State should be gone
      expect(rateLimitService.getState('key-reset')).toBeNull();
    });
  });

  describe('getStats', () => {
    it('should return correct statistics', () => {
      rateLimitService.recordRequest('key-stats-1', defaultRateLimit);
      rateLimitService.recordRequest('key-stats-1', defaultRateLimit);
      rateLimitService.recordRequest('key-stats-2', defaultRateLimit);

      const stats = rateLimitService.getStats();

      expect(stats.trackedKeys).toBe(2);
      expect(stats.activeKeys).toBe(2);
      expect(stats.totalRequestsMinute).toBe(3);
      expect(stats.totalRequestsHour).toBe(3);
      expect(stats.totalRequestsDay).toBe(3);
    });
  });

  describe('cleanup', () => {
    it('keeps a key whose windows have ended while its last day of history lasts (Req 20.4)', () => {
      rateLimitService.recordRequest('key-recent', defaultRateLimit);
      const now = Date.now();
      const internalState = (rateLimitService as any).limits.get('key-recent');
      internalState.minute.resetAt = now - 1000;
      internalState.hour.resetAt = now - 1000;
      internalState.day.resetAt = now - 1000;

      expect(rateLimitService.cleanup()).toBe(0);
      expect(rateLimitService.getHistory('key-recent').at(-1)?.count).toBe(1);
    });

    it('should remove expired entries', async () => {
      // Record a request
      rateLimitService.recordRequest('key-cleanup', defaultRateLimit);

      // Manually expire the state by modifying internal state
      const state = rateLimitService.getState('key-cleanup');
      expect(state).not.toBeNull();

      // Force expire all windows
      const now = Date.now();
      const internalState = (rateLimitService as any).limits.get('key-cleanup');
      internalState.minute.resetAt = now - 1000;
      internalState.hour.resetAt = now - 1000;
      internalState.day.resetAt = now - 1000;
      // and its request history a day old (Req 20.4 keeps the last 24 hours)
      internalState.hourly = [{ start: now - 25 * 60 * 60 * 1000, count: 1 }];

      // Cleanup should remove it
      const cleaned = rateLimitService.cleanup();
      expect(cleaned).toBe(1);

      // State should be gone
      expect(rateLimitService.getState('key-cleanup')).toBeNull();
    });
  });

  describe('periodic cleanup (#139)', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('drops the counters of keys that stopped calling, on its own timer', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
      const service = new RateLimitService({ ...config, cleanupIntervalMs: 5 * 60 * 1000 });
      await service.initialize();
      service.recordRequest('key-gone', defaultRateLimit);
      const now = Date.now();
      const internal = (service as any).limits.get('key-gone');
      internal.minute.resetAt = now - 1000;
      internal.hour.resetAt = now - 1000;
      internal.day.resetAt = now - 1000;
      internal.hourly = [{ start: now - 25 * 60 * 60 * 1000, count: 1 }];

      vi.advanceTimersByTime(5 * 60 * 1000);

      expect(service.getState('key-gone')).toBeNull();
      service.stop();
    });

    it('does not hold the process open, and stop() clears it', async () => {
      const service = new RateLimitService(config);
      await service.initialize();
      const timer = (service as any).cleanupInterval as NodeJS.Timeout | undefined;
      expect(timer).toBeDefined();
      expect(timer!.hasRef()).toBe(false);

      const cleared = vi.spyOn(globalThis, 'clearInterval');
      service.stop();
      expect(cleared).toHaveBeenCalledWith(timer);
    });
  });

  describe('crash-safe state file (#139)', () => {
    const limitsFile = () => path.join(testDir, 'rate-limits', 'limits.json');
    const leftovers = () => fs.readdirSync(path.join(testDir, 'rate-limits')).filter((name) => name !== 'limits.json');

    it('a write that fails part-way leaves the previous file whole (async path)', async () => {
      rateLimitService.recordRequest('key-before', defaultRateLimit);
      await (rateLimitService as any).persistState();
      const before = fs.readFileSync(limitsFile(), 'utf8');

      // The disk fills mid-write: half the JSON lands, then the write fails.
      const realWriteFile = fs.promises.writeFile;
      vi.spyOn(fs.promises, 'writeFile').mockImplementation((async (target: fs.PathLike, data: string) => {
        await realWriteFile(target, data.slice(0, Math.floor(data.length / 2)), 'utf8');
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      }) as typeof fs.promises.writeFile);

      rateLimitService.recordRequest('key-after', defaultRateLimit);
      await expect((rateLimitService as any).persistState()).rejects.toThrow('no space');

      expect(fs.readFileSync(limitsFile(), 'utf8')).toBe(before);
      expect(() => JSON.parse(fs.readFileSync(limitsFile(), 'utf8'))).not.toThrow();
      expect(leftovers()).toEqual([]);
      // still dirty, so the next tick tries again
      expect((rateLimitService as any).dirty).toBe(true);
    });

    it('a write that fails part-way leaves the previous file whole (sync path, on stop)', async () => {
      rateLimitService.recordRequest('key-before', defaultRateLimit);
      await (rateLimitService as any).persistState();
      const before = fs.readFileSync(limitsFile(), 'utf8');

      const realWriteFileSync = (await vi.importActual<typeof import('fs')>('fs')).writeFileSync;
      vi.mocked(fs.writeFileSync).mockImplementationOnce(((target: fs.PathOrFileDescriptor, data: string) => {
        realWriteFileSync(target, data.slice(0, Math.floor(data.length / 2)), 'utf8');
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      }) as typeof fs.writeFileSync);
      vi.spyOn(console, 'error').mockImplementation(() => {});

      rateLimitService.recordRequest('key-after', defaultRateLimit);
      rateLimitService.stop();

      expect(fs.readFileSync(limitsFile(), 'utf8')).toBe(before);
      expect(leftovers()).toEqual([]);
    });

    it('stop() during an interval write still writes the final state itself', async () => {
      rateLimitService.recordRequest('key-in-flight', defaultRateLimit);
      const realWriteFile = fs.promises.writeFile;
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      vi.spyOn(fs.promises, 'writeFile').mockImplementationOnce((async (...args: Parameters<typeof realWriteFile>) => {
        await held;
        return realWriteFile(...args);
      }) as typeof fs.promises.writeFile);

      // The interval tick takes its snapshot (clearing dirty), and the process stops before it lands.
      const inFlight = (rateLimitService as any).persistState();
      rateLimitService.stop();

      const onStop = JSON.parse(fs.readFileSync(limitsFile(), 'utf8'));
      expect(onStop.map((s: any) => s.keyId)).toEqual(['key-in-flight']);
      release();
      await inFlight;
      expect(JSON.parse(fs.readFileSync(limitsFile(), 'utf8'))).toEqual(onStop);
      expect(leftovers()).toEqual([]);
    });

    it('removes the temporary files a crash left behind when it starts', async () => {
      const dir = path.join(testDir, 'rate-limits');
      fs.writeFileSync(path.join(dir, 'limits.json.4242.7.tmp'), '[{"keyId": "half');
      fs.writeFileSync(path.join(dir, `limits.json.${process.pid}.1.tmp`), '');
      fs.writeFileSync(path.join(dir, 'unrelated.tmp'), 'kept');

      const restarted = new RateLimitService(config);
      await restarted.initialize();
      restarted.stop();

      expect(fs.readdirSync(dir).sort()).toEqual(['unrelated.tmp']);
    });

    it('an older write that finishes after a newer one does not put back older counters', async () => {
      rateLimitService.recordRequest('key-race', defaultRateLimit);
      const realWriteFile = fs.promises.writeFile;
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      vi.spyOn(fs.promises, 'writeFile').mockImplementationOnce((async (...args: Parameters<typeof realWriteFile>) => {
        await held;
        return realWriteFile(...args);
      }) as typeof fs.promises.writeFile);

      const slow = (rateLimitService as any).persistState();
      rateLimitService.recordRequest('key-race', defaultRateLimit);
      rateLimitService.stop(); // the final, synchronous write
      release();
      await slow;

      const saved = JSON.parse(fs.readFileSync(limitsFile(), 'utf8'));
      expect(saved.find((s: any) => s.keyId === 'key-race').minute.count).toBe(2);
      expect(leftovers()).toEqual([]);
    });
  });

  describe('persistence', () => {
    it('should persist state to disk on stop', async () => {
      rateLimitService.recordRequest('key-persist', defaultRateLimit);

      // Stop service (triggers sync persist)
      rateLimitService.stop();

      // Check file exists
      const limitsFile = path.join(testDir, 'rate-limits', 'limits.json');
      const stat = await fs.promises.stat(limitsFile);
      expect(stat.isFile()).toBe(true);

      // Verify content
      const content = await fs.promises.readFile(limitsFile, 'utf8');
      const data = JSON.parse(content);
      expect(data.some((s: any) => s.keyId === 'key-persist')).toBe(true);
    });

    it('should load persisted state on init', async () => {
      // Record request and stop
      rateLimitService.recordRequest('key-load', defaultRateLimit);
      rateLimitService.stop();

      // Create new service instance
      const newService = new RateLimitService(config);
      await newService.initialize();

      // State should be loaded
      const state = newService.getState('key-load');
      expect(state).not.toBeNull();
      expect(state?.minute.count).toBe(1);

      newService.stop();
    });

    it('should not load fully expired state', async () => {
      // Record request and manually expire
      rateLimitService.recordRequest('key-expired', defaultRateLimit);

      const now = Date.now();
      const internalState = (rateLimitService as any).limits.get('key-expired');
      internalState.minute.resetAt = now - 1000;
      internalState.hour.resetAt = now - 1000;
      internalState.day.resetAt = now - 1000;
      // and its request history a day old (Req 20.4 keeps the last 24 hours)
      internalState.hourly = [{ start: now - 25 * 60 * 60 * 1000, count: 1 }];

      rateLimitService.stop();

      // Create new service instance
      const newService = new RateLimitService(config);
      await newService.initialize();

      // Expired state should not be loaded
      const state = newService.getState('key-expired');
      expect(state).toBeNull();

      newService.stop();
    });
  });

  describe('window reset', () => {
    it('should reset window when expired', async () => {
      const lowLimit: RateLimitConfig = {
        requestsPerMinute: 2,
        requestsPerHour: 100,
        requestsPerDay: 1000,
        batchSizeLimit: 100,
        concurrentStreams: 5,
      };

      // Exhaust minute limit
      rateLimitService.recordRequest('key-window', lowLimit);
      rateLimitService.recordRequest('key-window', lowLimit);

      // Should be limited
      let result = rateLimitService.checkLimit('key-window', lowLimit);
      expect(result.allowed).toBe(false);

      // Manually expire the minute window
      const now = Date.now();
      const internalState = (rateLimitService as any).limits.get('key-window');
      internalState.minute.resetAt = now - 1000;

      // Should now be allowed (minute window reset)
      result = rateLimitService.recordRequest('key-window', lowLimit);
      expect(result.allowed).toBe(true);
      expect(result.remaining).toBe(1); // 2 - 1
    });
  });

  describe('limit warnings', () => {
    it('should log warning when approaching limit', () => {
      const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const lowLimit: RateLimitConfig = {
        requestsPerMinute: 5,
        requestsPerHour: 100,
        requestsPerDay: 1000,
        batchSizeLimit: 100,
        concurrentStreams: 5,
      };

      // Record 4 requests (80% of 5)
      for (let i = 0; i < 4; i++) {
        rateLimitService.recordRequest('key-warn', lowLimit);
      }

      // Should have logged warning
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('approaching minute limit'));
    });
  });
});
