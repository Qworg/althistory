import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { REPAIR_LOCK_FILE, RepairLockHeldError, acquireRepairLock, repairLiveStores, staleReason, type LiveOnlyPlan } from './liveStoreRepair';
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

  it('judges a file from before the record by when it was saved, allowing for the coarser file clock (review 2)', () => {
    expect(staleReason(head, { exists: true, syncedVersion: undefined, mtimeMs: headMs - 2001 })).toMatch(/before the latest version/);
    expect(staleReason(head, { exists: true, syncedVersion: undefined, mtimeMs: headMs - 1999 })).toBeNull();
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
  const plan = (unversioned: string[] = [], deletedInHistory: string[] = [], onCommit?: () => void): LiveOnlyPlan => ({
    unversioned,
    deletedInHistory,
    commit: vi.fn(async () => onCommit?.()),
  });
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
        planLiveOnly: vi.fn(async () => plan()),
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
      planLiveOnly: vi.fn(async (graphId: string) => plan([`${graphId}-node`], [], () => calls.push(`version ${graphId}`))),
    });

    const result = await repairLiveStores(d);

    // Kept: versioned, then recorded as holding the head. Behind: copied aside, versioned, marked rebuilding, rebuilt.
    expect(calls).toEqual(['version legacy-current', 'version legacy-behind', 'rebuild legacy-behind']);
    expect(result.versioned).toEqual({ 'legacy-current': ['legacy-current-node'], 'legacy-behind': ['legacy-behind-node'] });
    expect(result.adopted).toEqual(['legacy-current']);
    expect(result.rebuilt).toEqual(['legacy-behind']);
    expect(store.setSyncedVersion.mock.calls.map(([version]) => version)).toEqual([3, -1]);
    expect(backups().map((name) => name.split('_before-repair_')[0])).toEqual(['legacy-behind']);
  });

  it('rebuilds a store from before the record that holds what a version deleted, and notes it in the copy (review 2)', async () => {
    write('resurrecting', undefined, new Date(headMs + 60_000));
    const { deps: d, calls } = deps({
      graphIds: async () => ['resurrecting'],
      planLiveOnly: vi.fn(async () => plan(['kept'], ['deleted-b'], () => calls.push('version'))),
    });

    const result = await repairLiveStores(d);

    expect(calls).toEqual(['version', 'rebuild resurrecting']);
    expect(result.rebuilt).toEqual(['resurrecting']);
    const [copy] = backups();
    const note = JSON.parse(fs.readFileSync(path.join(dir, 'backups', copy), 'utf8')).repair;
    expect(note).toMatchObject({ reason: 'it holds entities a version deleted', versioned: ['kept'], notBroughtBack: ['deleted-b'] });
  });

  it('marks a store as rebuilding before it rebuilds it, so a failed rebuild is done again (review 2)', async () => {
    write('broken', undefined, new Date(headMs - 60_000));
    const { deps: d, store } = deps({ graphIds: async () => ['broken'] });

    const result = await repairLiveStores(d);

    expect(result.failed).toEqual(['broken']);
    expect(store.setSyncedVersion).toHaveBeenCalledWith(-1);
    expect(store.flush).toHaveBeenCalled();
  });

  it('keeps the newest three copies of a graph taken before a repair (review 2)', async () => {
    fs.mkdirSync(path.join(dir, 'backups'));
    for (const day of ['01', '02', '03', '04']) fs.writeFileSync(path.join(dir, 'backups', `behind_before-repair_2020-01-${day}T00-00-00-000Z.json`), '{}');
    fs.writeFileSync(path.join(dir, 'backups', 'other_before-repair_2020-01-01T00-00-00-000Z.json'), '{}');
    write('behind', 1);
    const { deps: d } = deps({ graphIds: async () => ['behind'] });

    await repairLiveStores(d);

    const ours = backups().filter((name) => name.startsWith('behind_')).sort();
    expect(ours).toHaveLength(3);
    expect(ours[0]).toContain('2020-01-03');
    expect(backups()).toContain('other_before-repair_2020-01-01T00-00-00-000Z.json');
  });

  it('makes a live store with no version its first version, never rebuilds it (review 1)', async () => {
    write('no-head');
    let committed = false;
    const { deps: d, calls, store } = deps({
      graphIds: async () => ['no-head', 'no-file'],
      latestVersion: async (graphId: string) => (graphId === 'no-head' && committed ? ({ ...head, version: 0 } as VersionRef) : null),
      planLiveOnly: vi.fn(async (graphId: string) =>
        plan([`${graphId}-node`], [], () => {
          committed = true;
          calls.push(`version ${graphId}`);
        })
      ),
    });

    const result = await repairLiveStores(d);

    expect(calls).toEqual(['version no-head']);
    expect(result).toEqual({ rebuilt: [], adopted: ['no-head'], versioned: { 'no-head': ['no-head-node'] }, failed: [] });
    expect(store.setSyncedVersion).toHaveBeenCalledWith(0);
    expect(backups()).toEqual([]);
  });
});

describe('acquireRepairLock (review 2)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'repair-lock-'));
  });

  afterEach(async () => {
    await fs.promises.rm(dir, { recursive: true, force: true });
  });

  it('refuses, or waits for, a lock a live process holds, and takes over one whose process is gone', async () => {
    const release = await acquireRepairLock(dir, { wait: false });
    // Held (by this live process, as another would hold it).
    fs.writeFileSync(path.join(dir, REPAIR_LOCK_FILE), JSON.stringify({ pid: process.ppid, startedAt: 'then' }));
    await expect(acquireRepairLock(dir, { wait: false })).rejects.toBeInstanceOf(RepairLockHeldError);
    const waiting = acquireRepairLock(dir, { wait: true, pollMs: 10 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    fs.unlinkSync(path.join(dir, REPAIR_LOCK_FILE));
    const releaseWaiter = await waiting;
    await releaseWaiter();
    expect(fs.existsSync(path.join(dir, REPAIR_LOCK_FILE))).toBe(false);
    // A release of a lock taken over is no release of the new holder's.
    await release();

    // A pid that is gone: taken over.
    fs.writeFileSync(path.join(dir, REPAIR_LOCK_FILE), JSON.stringify({ pid: 2 ** 22 + 12345, startedAt: 'then' }));
    const taken = await acquireRepairLock(dir, { wait: false });
    expect(JSON.parse(fs.readFileSync(path.join(dir, REPAIR_LOCK_FILE), 'utf8')).pid).toBe(process.pid);
    await taken();
  });
});
