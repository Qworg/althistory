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

  const write = (name: string, synced?: number, mtime?: Date) => {
    const file = path.join(dir, `${name}.json`);
    fs.writeFileSync(file, JSON.stringify({ ...(synced === undefined ? {} : { syncedVersion: synced }), nodes: { [`${name}-node`]: {} } }, null, 2));
    if (mtime) fs.utimesSync(file, mtime, mtime);
  };
  const deps = (overrides: Partial<Parameters<typeof repairLiveStores>[0]> & { graphIds: () => Promise<string[]> }) => {
    const store = { setSyncedVersion: vi.fn(), flush: vi.fn(async () => undefined) };
    const calls: string[] = [];
    return {
      store,
      calls,
      deps: {
        latestVersion: async () => ({ ...head } as VersionRef),
        liveStoreFile: (graphId: string) => path.join(dir, `${graphId}.json`),
        backupDirectory: path.join(dir, 'backups'),
        versionLiveOnly: vi.fn(async (graphId: string) => {
          calls.push(`version ${graphId}`);
          return [] as string[];
        }),
        materialize: vi.fn(async (graphId: string) => {
          calls.push(`rebuild ${graphId}`);
          if (graphId === 'broken') throw new Error('the version store is unreadable');
        }),
        withStore: async <T>(_graphId: string, use: (store: LocalGraphStore) => Promise<T> | T) => use(store as unknown as LocalGraphStore),
        logger,
        ...overrides,
      },
    };
  };
  const backups = () => (fs.existsSync(path.join(dir, 'backups')) ? fs.readdirSync(path.join(dir, 'backups')) : []);

  it('rebuilds the stale (each copied aside first), leaves the current, and carries on past a failure', async () => {
    write('behind', 1);
    write('current', 3);
    write('broken', 0);
    const { deps: d, calls } = deps({ graphIds: async () => ['behind', 'current', 'missing', 'broken'] });

    const result = await repairLiveStores(d);

    expect(result).toEqual({ rebuilt: ['behind', 'missing'], adopted: [], versioned: {}, failed: ['broken'] });
    expect(calls).toEqual(['rebuild behind', 'rebuild missing', 'rebuild broken']);
    // A store that had a file is copied aside before its rebuild; one with no file has nothing to copy.
    expect(backups().map((name) => name.split('_before-repair_')[0]).sort()).toEqual(['behind', 'broken']);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'backups', backups().find((name) => name.startsWith('behind'))!), 'utf8')).nodes).toHaveProperty('behind-node');
  });

  it('versions what only the live store holds before anything else, for a file from before the record (review 1)', async () => {
    write('legacy-current', undefined, new Date(headMs + 60_000));
    write('legacy-behind', undefined, new Date(headMs - 60_000));
    const { deps: d, calls, store } = deps({
      graphIds: async () => ['legacy-current', 'legacy-behind'],
      versionLiveOnly: vi.fn(async (graphId: string) => {
        calls.push(`version ${graphId}`);
        return [`${graphId}-node`];
      }),
      latestVersion: vi.fn(async () => ({ ...head } as VersionRef)),
    });

    const result = await repairLiveStores(d);

    // Kept: versioned, then recorded as holding the head. Behind: copied aside, versioned, then rebuilt.
    expect(calls).toEqual(['version legacy-current', 'version legacy-behind', 'rebuild legacy-behind']);
    expect(result.versioned).toEqual({ 'legacy-current': ['legacy-current-node'], 'legacy-behind': ['legacy-behind-node'] });
    expect(result.adopted).toEqual(['legacy-current']);
    expect(result.rebuilt).toEqual(['legacy-behind']);
    expect(store.setSyncedVersion).toHaveBeenCalledWith(3);
    expect(backups().map((name) => name.split('_before-repair_')[0])).toEqual(['legacy-behind']);
  });

  it('makes a live store with no version its first version, never rebuilds it (review 1)', async () => {
    write('no-head');
    const { deps: d, calls } = deps({
      graphIds: async () => ['no-head', 'no-file'],
      latestVersion: async () => null,
      versionLiveOnly: vi.fn(async (graphId: string) => {
        calls.push(`version ${graphId}`);
        return [`${graphId}-node`];
      }),
    });

    const result = await repairLiveStores(d);

    expect(calls).toEqual(['version no-head']);
    expect(result).toEqual({ rebuilt: [], adopted: ['no-head'], versioned: { 'no-head': ['no-head-node'] }, failed: [] });
    expect(backups()).toEqual([]);
  });
});
