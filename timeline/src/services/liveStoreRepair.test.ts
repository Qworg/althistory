import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { repairLiveStores, staleReason } from './liveStoreRepair';
import type { VersionRef } from '@/models/Graph';
import type { LocalGraphStore } from '@/utils/LocalGraphStore';
import type { ILogger } from '@/utils/logger';

const head = { version: 3, timestamp: '2026-01-02T00:00:00.000Z' };
const headMs = Date.UTC(2026, 0, 2);

describe('staleReason', () => {
  it('rebuilds a store with no file, no version, an unfinished rebuild or an older version', () => {
    expect(staleReason(head, { exists: false, syncedVersion: undefined, mtimeMs: 0 })).toBe('it has no file');
    expect(staleReason(head, { exists: true, syncedVersion: null, mtimeMs: headMs + 1 })).toMatch(/no version/);
    expect(staleReason(head, { exists: true, syncedVersion: -1, mtimeMs: headMs + 1 })).toMatch(/did not finish/);
    expect(staleReason(head, { exists: true, syncedVersion: 2, mtimeMs: headMs + 1 })).toBe('it holds version 2 of 3');
  });

  it('leaves a store that holds the head, whenever it was saved', () => {
    expect(staleReason(head, { exists: true, syncedVersion: 3, mtimeMs: 0 })).toBeNull();
  });

  it('judges a file from before the record by when it was saved', () => {
    expect(staleReason(head, { exists: true, syncedVersion: undefined, mtimeMs: headMs - 1 })).toMatch(/before the latest version/);
    expect(staleReason(head, { exists: true, syncedVersion: undefined, mtimeMs: headMs + 1 })).toBeNull();
  });
});

describe('repairLiveStores', () => {
  let dir: string;
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as unknown as ILogger;

  beforeEach(async () => {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'live-store-repair-'));
  });

  afterEach(async () => {
    await fs.promises.rm(dir, { recursive: true, force: true });
  });

  it('rebuilds the stale, adopts a current file from before the record, and carries on past a failure', async () => {
    const write = (name: string, synced?: number) =>
      fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify({ ...(synced === undefined ? {} : { syncedVersion: synced }), nodes: {} }, null, 2));
    write('behind', 1);
    write('current', 3);
    write('legacy');
    write('broken', 0);
    const materialize = vi.fn(async (graphId: string) => {
      if (graphId === 'broken') throw new Error('the version store is unreadable');
    });
    const store = { setSyncedVersion: vi.fn(), flush: vi.fn(async () => undefined) };

    const result = await repairLiveStores({
      graphIds: async () => ['behind', 'current', 'legacy', 'missing', 'unversioned', 'broken'],
      latestVersion: async (graphId) => (graphId === 'unversioned' ? null : ({ ...head } as VersionRef)),
      liveStoreFile: (graphId) => path.join(dir, `${graphId}.json`),
      materialize,
      withStore: async (_graphId, use) => use(store as unknown as LocalGraphStore),
      logger,
    });

    expect(result).toEqual({ rebuilt: ['behind', 'missing'], adopted: ['legacy'], failed: ['broken'] });
    expect(materialize.mock.calls.map(([graphId]) => graphId)).toEqual(['behind', 'missing', 'broken']);
    expect(store.setSyncedVersion).toHaveBeenCalledWith(3);
    expect(store.flush).toHaveBeenCalledTimes(1);
  });
});
