/**
 * A cloud live-store rebuild that a crash or a refused transaction cuts short
 * is recorded, and finished at the next start (#87).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { FileLiveRebuildMarkers } from './liveRebuildMarkers';
import { LiveStoreSyncService, MAX_REBUILD_ATTEMPTS, RETRY_INTERVAL_MS } from './LiveStoreSyncService';
import { LiveStoreRebuildPendingError, ValidationError } from '@/utils/errors';
import { withGraphWrite } from '@/utils/graphWriteLock';
import { RequestBudget, checkpoint, runWithBudget } from '@/utils/requestBudget';
import type { GraphScopedRepositories } from '@/container';
import type { ResolvedGraphData } from '@/repositories/VersionRepository';
import { SilentLogger } from '@/utils/logger';

describe('live-store rebuild markers (#87)', () => {
  let dir: string;
  let markers: FileLiveRebuildMarkers;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'live-rebuilds-'));
    markers = new FileLiveRebuildMarkers(path.join(dir, 'live-rebuilds'));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const head: ResolvedGraphData = {
    events: { e1: { description: 'E1', actor: 'A', target: 'B', timestamp: '1700-01-01T00:00:00.000Z' } },
    arcs: {},
    relationships: {},
    pressures: {},
  };

  /** A sync service over stub stores; `clear` decides what clearing the live data does. */
  function service(clear: (graphId: string) => Promise<void>, existing = new Set(['g1', 'g2'])) {
    const created: string[] = [];
    const repositories = {
      eventRepository: {
        create: vi.fn(async (data: { id: string }) => {
          created.push(data.id);
        }),
      },
      arcRepository: { create: vi.fn() },
      causalService: { restoreCausalLink: vi.fn() },
    } as unknown as GraphScopedRepositories;
    const sync = new LiveStoreSyncService({
      checkout: async () => head,
      scopedRepositories: async () => repositories,
      clearLiveStore: clear,
      markers,
      graphExists: async (graphId) => existing.has(graphId),
      logger: new SilentLogger(),
    });
    return { sync, created };
  }

  it('records a rebuild before it clears anything, and forgets it once the head is back', async () => {
    let markedWhileClearing: string[] = [];
    const { sync, created } = service(async () => {
      markedWhileClearing = (await markers.list()).map((marker) => marker.graphId);
    });

    await sync.materialize('g1', 'rollback');

    expect(markedWhileClearing).toEqual(['g1']);
    expect(created).toEqual(['e1']);
    expect(await markers.list()).toEqual([]);
  });

  it('keeps the record of a rebuild that failed, and finishes it at the next start', async () => {
    const failing = service(async () => {
      throw new Error('Neo4j: the transaction exceeded its memory limit');
    });
    await expect(failing.sync.materialize('g1', 'merge')).rejects.toThrow(/memory limit/);
    expect(await markers.list()).toEqual([expect.objectContaining({ graphId: 'g1', reason: 'merge' })]);

    // The next process: the same records, a store that clears.
    const restarted = service(async () => undefined);
    expect(await restarted.sync.resumeInterrupted()).toEqual({ resumed: ['g1'], failed: [] });
    expect(restarted.created).toEqual(['e1']);
    expect(await markers.list()).toEqual([]);
  });

  it('drops the record of a graph deleted since, and keeps one that fails again', async () => {
    await markers.begin('gone', 'import');
    await markers.begin('g2', 'branch');
    const { sync } = service(async () => {
      throw new Error('still refused');
    });

    expect(await sync.resumeInterrupted()).toEqual({ resumed: [], failed: ['g2'] });
    expect((await markers.list()).map((marker) => marker.graphId)).toEqual(['g2']);
  });

  it('names any graph id safely as a file, and reads a damaged record by its name', async () => {
    await markers.begin('../odd/id with spaces', 'sync');
    const [file] = await fs.readdir(path.join(dir, 'live-rebuilds'));
    await fs.writeFile(path.join(dir, 'live-rebuilds', file!), '{ torn');

    expect(await markers.list()).toEqual([{ graphId: '../odd/id with spaces', reason: 'sync', startedAt: '' }]);
    await markers.end('../odd/id with spaces');
    expect(await markers.list()).toEqual([]);
  });
  it('records the rebuild before it reads the head, so a failure there is finished too (#87 review)', async () => {
    let markedAtCheckout: string[] = [];
    const sync = new LiveStoreSyncService({
      checkout: async () => {
        markedAtCheckout = (await markers.list()).map((marker) => marker.graphId);
        throw new Error('the version store is unreadable');
      },
      scopedRepositories: async () => ({}) as GraphScopedRepositories,
      clearLiveStore: async () => undefined,
      markers,
      logger: new SilentLogger(),
    });

    await expect(sync.materialize('g1', 'rollback')).rejects.toThrow(/unreadable/);
    expect(markedAtCheckout).toEqual(['g1']);
    expect(await markers.list()).toEqual([expect.objectContaining({ graphId: 'g1', reason: 'rollback' })]);
  });

  it('refuses a graph whose rebuild failed at once, and rebuilds it in the background (#87 review)', async () => {
    let clears = 0;
    let refuse = 2;
    const { sync, created } = service(async () => {
      clears += 1;
      if (refuse > 0) {
        refuse -= 1;
        throw new Error('Neo4j refused the transaction');
      }
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await expect(sync.materialize('g1', 'merge')).rejects.toThrow(/refused/);
      // Another graph is served as it is.
      await sync.ensureLive('g2');
      expect(clears).toBe(1);

      // Two requests at once are both refused straight away, and start one rebuild, which fails.
      const both = await Promise.allSettled([sync.ensureLive('g1'), sync.ensureLive('g1')]);
      expect(
        both.every((outcome) => outcome.status === 'rejected' && outcome.reason instanceof LiveStoreRebuildPendingError)
      ).toBe(true);
      await sync.retryOf('g1');
      expect(clears).toBe(2);

      // Within the interval a request is refused without another attempt.
      await expect(sync.ensureLive('g1')).rejects.toBeInstanceOf(LiveStoreRebuildPendingError);
      expect(sync.retryOf('g1')).toBeUndefined();
      expect(clears).toBe(2);

      // After it, a request starts the rebuild that succeeds; the next is served.
      vi.setSystemTime(Date.now() + RETRY_INTERVAL_MS);
      await expect(sync.ensureLive('g1')).rejects.toBeInstanceOf(LiveStoreRebuildPendingError);
      await sync.retryOf('g1');
      expect(clears).toBe(3);
      expect(created).toEqual(['e1']);
      expect(await markers.list()).toEqual([]);
      await sync.ensureLive('g1');
      expect(clears).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('serves a graph whose interrupted rebuild failed again at startup only once it is rebuilt', async () => {
    await markers.begin('g1', 'import');
    let refuse = true;
    const { sync, created } = service(async () => {
      if (refuse) throw new Error('still refused');
    });

    expect(await sync.resumeInterrupted()).toEqual({ resumed: [], failed: ['g1'] });
    refuse = false;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await expect(sync.ensureLive('g1')).rejects.toBeInstanceOf(LiveStoreRebuildPendingError);
      await sync.retryOf('g1');
      await sync.ensureLive('g1');
    } finally {
      vi.useRealTimers();
    }
    expect(created).toEqual(['e1']);
    expect(await markers.list()).toEqual([]);
  });

  it('rebuilds on a budget of its own, not that of the request that found the graph unfinished (second review)', async () => {
    let refuse = true;
    const { sync, created } = service(async () => {
      // As `cancellableSession` does before a batched delete: a request whose time is up stops here.
      checkpoint();
      if (refuse) throw new Error('Neo4j refused the transaction');
    });
    await expect(sync.materialize('g1', 'rollback')).rejects.toThrow(/refused/);
    refuse = false;

    // A request with almost no time left; its budget runs out before the rebuild gets going.
    const budget = new RequestBudget(1, () => undefined);
    budget.start();
    try {
      await expect(runWithBudget(budget, () => sync.ensureLive('g1'))).rejects.toBeInstanceOf(
        LiveStoreRebuildPendingError
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      await sync.retryOf('g1');
    } finally {
      budget.dispose();
    }
    expect(created).toEqual(['e1']);
    await sync.ensureLive('g1');
  });

  it('waits in the background as long as another write holds the graph, past the limit of a request', async () => {
    let refuse = true;
    const { sync, created } = service(async () => {
      if (refuse) throw new Error('refused');
    });
    await expect(sync.materialize('g1', 'rollback')).rejects.toThrow(/refused/);
    refuse = false;
    let release!: () => void;
    const held = withGraphWrite('g1', () => new Promise<void>((resolve) => (release = resolve)));
    vi.stubEnv('GRAPH_WRITE_WAIT_MS', '100');
    const budget = new RequestBudget(60_000, () => undefined);
    budget.start();
    try {
      await expect(runWithBudget(budget, () => sync.ensureLive('g1'))).rejects.toBeInstanceOf(
        LiveStoreRebuildPendingError
      );
      await new Promise((resolve) => setTimeout(resolve, 250));
      release();
      await held;
      await sync.retryOf('g1');
    } finally {
      budget.dispose();
      vi.unstubAllEnvs();
    }
    expect(created).toEqual(['e1']);
    await sync.ensureLive('g1');
  });

  it('keeps a rebuild unfinished when the database refuses its writes, and skips only bad entities (second review)', async () => {
    const twoEvents: ResolvedGraphData = {
      events: {
        e1: { description: 'E1', actor: 'A', target: 'B', timestamp: '1700-01-01T00:00:00.000Z' },
        e2: { description: 'E2', actor: 'A', target: 'B', timestamp: '1701-01-01T00:00:00.000Z' },
      },
      arcs: {},
      relationships: {
        l1: {
          cause_event_id: 'e1',
          effect_event_id: 'e2',
          weight: 0.5,
          confidence: 0.5,
          evidence: 'x',
          relationship_type: 'direct',
        },
        l2: {
          cause_event_id: 'e1',
          effect_event_id: 'gone',
          weight: 0.5,
          confidence: 0.5,
          evidence: 'x',
          relationship_type: 'direct',
        },
      },
      pressures: {},
    };
    let writes: 'refused' | 'one bad' | 'fine' = 'refused';
    const restored: string[] = [];
    const repositories = {
      eventRepository: {
        create: vi.fn(async (data: { id: string }) => {
          if (writes === 'refused')
            throw new Error('Failed to create event: Neo.TransientError.General.DatabaseUnavailable');
          if (writes === 'one bad' && data.id === 'e2')
            throw new ValidationError('description is required', 'description', '');
        }),
      },
      arcRepository: { create: vi.fn() },
      causalService: {
        restoreCausalLink: vi.fn(async (link: { id: string }) => {
          restored.push(link.id);
        }),
      },
    } as unknown as GraphScopedRepositories;
    const sync = new LiveStoreSyncService({
      checkout: async () => twoEvents,
      scopedRepositories: async () => repositories,
      clearLiveStore: async () => undefined,
      markers,
      logger: new SilentLogger(),
    });

    // Every write refused: not a rebuilt graph. The marker stays and the graph is refused.
    await expect(sync.materialize('g1', 'rollback')).rejects.toThrow(/DatabaseUnavailable/);
    expect((await markers.list()).map((marker) => marker.graphId)).toEqual(['g1']);
    await expect(sync.ensureLive('g1')).rejects.toBeInstanceOf(LiveStoreRebuildPendingError);
    await sync.retryOf('g1');

    // An entity the store refuses for what it holds is skipped and reported, as before.
    writes = 'one bad';
    const result = await sync.materialize('g1', 'rollback');
    expect(result.events).toBe(1);
    expect(result.skipped.map((entry) => entry.id).sort()).toEqual(['e2', 'l1', 'l2']);
    expect(restored).toEqual([]);
    expect(await markers.list()).toEqual([]);
    await sync.ensureLive('g1');
  });

  it(`stops retrying a rebuild after ${MAX_REBUILD_ATTEMPTS} failures in a row, until one succeeds (third review)`, async () => {
    let clears = 0;
    let refuse = true;
    const { sync } = service(async () => {
      clears += 1;
      if (refuse) throw new Error('Neo4j refused the transaction');
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await expect(sync.materialize('g1', 'merge')).rejects.toThrow(/refused/);
      // The first failure and the retries after it.
      for (let attempt = 2; attempt <= MAX_REBUILD_ATTEMPTS; attempt += 1) {
        vi.setSystemTime(Date.now() + RETRY_INTERVAL_MS);
        const refused = await sync.ensureLive('g1').catch((error: unknown) => error);
        expect(refused).toBeInstanceOf(LiveStoreRebuildPendingError);
        expect((refused as LiveStoreRebuildPendingError).stopped).toBe(false);
        await sync.retryOf('g1');
      }
      expect(clears).toBe(MAX_REBUILD_ATTEMPTS);

      // No more: the graph is still refused, with a message that says what repairs it, and nothing is retried.
      vi.setSystemTime(Date.now() + 100 * RETRY_INTERVAL_MS);
      const stopped = await sync.ensureLive('g1').catch((error: unknown) => error);
      expect(stopped).toBeInstanceOf(LiveStoreRebuildPendingError);
      expect((stopped as LiveStoreRebuildPendingError).stopped).toBe(true);
      expect((stopped as Error).message).toMatch(/no longer retried.*roll.*back.*re-import/i);
      expect(sync.retryOf('g1')).toBeUndefined();
      expect(clears).toBe(MAX_REBUILD_ATTEMPTS);

      // A rebuild that succeeds (a rollback's, a re-import's) serves the graph again and starts the count afresh.
      refuse = false;
      await sync.materialize('g1', 'rollback');
      await sync.ensureLive('g1');
      refuse = true;
      await expect(sync.materialize('g1', 'merge')).rejects.toThrow(/refused/);
      vi.setSystemTime(Date.now() + RETRY_INTERVAL_MS);
      const again = await sync.ensureLive('g1').catch((error: unknown) => error);
      expect((again as LiveStoreRebuildPendingError).stopped).toBe(false);
      await sync.retryOf('g1');
    } finally {
      vi.useRealTimers();
    }
  });
});
