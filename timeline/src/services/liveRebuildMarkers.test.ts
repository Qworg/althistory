/**
 * A cloud live-store rebuild that a crash or a refused transaction cuts short
 * is recorded, and finished at the next start (#87).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { FileLiveRebuildMarkers } from './liveRebuildMarkers';
import { LiveStoreSyncService } from './LiveStoreSyncService';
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
      eventRepository: { create: vi.fn(async (data: { id: string }) => { created.push(data.id); }) },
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
});
