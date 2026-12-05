import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  REPAIR_LOCK_FILE,
  RepairLockHeldError,
  acquireRepairLock,
  repairLiveStores,
  staleReason,
  type LiveOnlyPlan,
} from './liveStoreRepair';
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

  it('judges a file from before the record by when it was saved, allowing only for the coarser file clock (review 3)', () => {
    expect(staleReason(head, { exists: true, syncedVersion: undefined, mtimeMs: headMs - 1000 })).toMatch(
      /before the latest version/
    );
    expect(staleReason(head, { exists: true, syncedVersion: undefined, mtimeMs: headMs - 51 })).toMatch(
      /before the latest version/
    );
    expect(staleReason(head, { exists: true, syncedVersion: undefined, mtimeMs: headMs - 49 })).toBeNull();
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
    fs.writeFileSync(
      file,
      JSON.stringify(
        { ...(synced === undefined ? {} : { syncedVersion: synced }), nodes: { [`${name}-node`]: {} } },
        null,
        2
      )
    );
    if (mtime) fs.utimesSync(file, mtime, mtime);
  };
  const plan = (
    unversioned: string[] = [],
    deletedInHistory: string[] = [],
    onCommit?: () => void,
    found: Partial<Pick<LiveOnlyPlan, 'leftOut' | 'missingFromStore' | 'differsFromHead'>> = {}
  ): LiveOnlyPlan => ({
    unversioned,
    deletedInHistory,
    leftOut: [],
    missingFromStore: [],
    differsFromHead: [],
    ...found,
    commit: vi.fn(async () => onCommit?.()),
  });
  const deps = (overrides: Partial<Parameters<typeof repairLiveStores>[0]> & { graphIds: () => Promise<string[]> }) => {
    const store = { setSyncedVersion: vi.fn(), flush: vi.fn(async () => undefined) };
    const calls: string[] = [];
    return {
      store,
      calls,
      deps: {
        latestVersion: async () => ({ ...head }) as VersionRef,
        liveStoreFile: (graphId: string) => path.join(dir, `${graphId}.json`),
        backupDirectory: path.join(dir, 'backups'),
        planLiveOnly: vi.fn(async () => plan()),
        materialize: vi.fn(async (graphId: string) => {
          calls.push(`rebuild ${graphId}`);
          if (graphId === 'broken') throw new Error('the version store is unreadable');
        }),
        withStore: async <T>(_graphId: string, use: (store: LocalGraphStore) => Promise<T> | T) =>
          use(store as unknown as LocalGraphStore),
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
    expect(
      backups()
        .map((name) => name.split('_before-repair_')[0])
        .sort()
    ).toEqual(['behind', 'broken']);
    expect(
      JSON.parse(
        fs.readFileSync(path.join(dir, 'backups', backups().find((name) => name.startsWith('behind'))!), 'utf8')
      ).nodes
    ).toHaveProperty('behind-node');
  });

  it('versions what only the live store holds before anything else, for a file from before the record (review 1)', async () => {
    write('legacy-current', undefined, new Date(headMs + 60_000));
    write('legacy-behind', undefined, new Date(headMs - 60_000));
    const {
      deps: d,
      calls,
      store,
    } = deps({
      graphIds: async () => ['legacy-current', 'legacy-behind'],
      planLiveOnly: vi.fn(async (graphId: string) =>
        plan([`${graphId}-node`], [], () => calls.push(`version ${graphId}`))
      ),
    });

    const result = await repairLiveStores(d);

    // Kept: versioned, then recorded as holding the head. Behind: copied aside, versioned, marked rebuilding, rebuilt.
    expect(calls).toEqual(['version legacy-current', 'version legacy-behind', 'rebuild legacy-behind']);
    expect(result.versioned).toEqual({
      'legacy-current': ['legacy-current-node'],
      'legacy-behind': ['legacy-behind-node'],
    });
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
    expect(note).toMatchObject({
      reason: 'it holds entities a version deleted',
      versioned: ['kept'],
      notBroughtBack: ['deleted-b'],
    });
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
    for (const day of ['01', '02', '03', '04'])
      fs.writeFileSync(path.join(dir, 'backups', `behind_before-repair_2020-01-${day}T00-00-00-000Z.json`), '{}');
    fs.writeFileSync(path.join(dir, 'backups', 'other_before-repair_2020-01-01T00-00-00-000Z.json'), '{}');
    write('behind', 1);
    const { deps: d } = deps({ graphIds: async () => ['behind'] });

    await repairLiveStores(d);

    const ours = backups()
      .filter((name) => name.startsWith('behind_'))
      .sort();
    expect(ours).toHaveLength(3);
    expect(ours[0]).toContain('2020-01-03');
    expect(backups()).toContain('other_before-repair_2020-01-01T00-00-00-000Z.json');
  });

  it('rebuilds a store from before the record that lacks what the head holds or says it differently, whenever it was saved (review 3)', async () => {
    write('lacking', undefined, new Date(headMs + 60_000));
    write('differing', undefined, new Date(headMs + 60_000));
    write('same', undefined, new Date(headMs + 60_000));
    const found: Record<string, Partial<Pick<LiveOnlyPlan, 'missingFromStore' | 'differsFromHead'>>> = {
      lacking: { missingFromStore: ['c'] },
      differing: { differsFromHead: ['a'] },
      same: {},
    };
    const { deps: d, calls } = deps({
      graphIds: async () => ['lacking', 'differing', 'same'],
      planLiveOnly: vi.fn(async (graphId: string) => plan([], [], undefined, found[graphId])),
    });

    const result = await repairLiveStores(d);

    expect(calls).toEqual(['rebuild lacking', 'rebuild differing']);
    expect(result.adopted).toEqual(['same']);
    const noteOf = (graphId: string) =>
      JSON.parse(
        fs.readFileSync(path.join(dir, 'backups', backups().find((name) => name.startsWith(`${graphId}_`))!), 'utf8')
      ).repair;
    expect(noteOf('lacking')).toMatchObject({
      reason: 'it lacks 1 entities the head holds',
      missingFromStore: ['c'],
      legacy: true,
    });
    expect(noteOf('differing')).toMatchObject({
      reason: '1 of its entities differ from the head',
      differsFromHead: ['a'],
    });
  });

  it('leaves out of the commit a link whose event no version holds, and notes it (review 3)', async () => {
    // Saved after the head: the link alone is why it is rebuilt.
    write('dangling', undefined, new Date(headMs + 60_000));
    const { deps: d } = deps({
      graphIds: async () => ['dangling'],
      planLiveOnly: vi.fn(async () =>
        plan(['event-u', 'link-to-nowhere'], [], undefined, { leftOut: ['link-to-nowhere'] })
      ),
    });

    const result = await repairLiveStores(d);

    expect(result.rebuilt).toEqual(['dangling']);
    expect(result.versioned).toEqual({ dangling: ['event-u'] });
    const [copy] = backups();
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'backups', copy), 'utf8')).repair).toMatchObject({
      reason: 'it holds links whose event no version holds',
      versioned: ['event-u'],
      leftOut: ['link-to-nowhere'],
    });
  });

  it('logs how many ids and the first few, and keeps them all in the copy (review 4)', async () => {
    write('many', undefined, new Date(headMs + 60_000));
    const differing = Array.from({ length: 50 }, (_, i) => `e${i}`);
    const { deps: d } = deps({
      graphIds: async () => ['many'],
      planLiveOnly: vi.fn(async () => plan([], [], undefined, { differsFromHead: differing })),
    });

    await repairLiveStores(d);

    const logged = vi
      .mocked(logger.warn)
      .mock.calls.filter(([message]) => String(message).startsWith('Dropping content'))
      .at(-1)![1] as { count: number; ids: string[] };
    expect(logged.count).toBe(50);
    expect(logged.ids).toEqual(differing.slice(0, 20));
    const [copy] = backups();
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'backups', copy), 'utf8')).repair.differsFromHead).toEqual(
      differing
    );
  });

  it('takes no second copy of a store already marked as rebuilding, so the first copy stays (review 3)', async () => {
    write('again', -1);
    const { deps: d, calls } = deps({ graphIds: async () => ['again'] });

    await repairLiveStores(d);

    expect(calls).toEqual(['rebuild again']);
    expect(backups()).toEqual([]);
  });

  it('makes a live store with no version its first version, never rebuilds it (review 1)', async () => {
    write('no-head');
    let committed = false;
    const {
      deps: d,
      calls,
      store,
    } = deps({
      graphIds: async () => ['no-head', 'no-file'],
      latestVersion: async (graphId: string) =>
        graphId === 'no-head' && committed ? ({ ...head, version: 0 } as VersionRef) : null,
      planLiveOnly: vi.fn(async (graphId: string) =>
        plan([`${graphId}-node`], [], () => {
          committed = true;
          calls.push(`version ${graphId}`);
        })
      ),
    });

    const result = await repairLiveStores(d);

    expect(calls).toEqual(['version no-head']);
    expect(result).toEqual({
      rebuilt: [],
      adopted: ['no-head'],
      versioned: { 'no-head': ['no-head-node'] },
      failed: [],
    });
    expect(store.setSyncedVersion).toHaveBeenCalledWith(0);
    expect(backups()).toEqual([]);
  });
});

describe('acquireRepairLock (review 3)', () => {
  let dir: string;
  const lockFile = () => path.join(dir, REPAIR_LOCK_FILE);
  const age = (ms: number) => {
    const then = new Date(Date.now() - ms);
    fs.utimesSync(lockFile(), then, then);
  };

  beforeEach(async () => {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'repair-lock-'));
  });

  afterEach(async () => {
    await fs.promises.rm(dir, { recursive: true, force: true });
  });

  it('refuses, or waits for, a lock that is fresh whatever process it names', async () => {
    // Pid 1 (a container's init) is always alive, and pids say nothing across hosts: only the time decides.
    fs.writeFileSync(lockFile(), JSON.stringify({ pid: 1, hostname: 'elsewhere', startedAt: 'then' }));
    await expect(acquireRepairLock(dir, { wait: false })).rejects.toBeInstanceOf(RepairLockHeldError);
    const waiting = acquireRepairLock(dir, { wait: true, pollMs: 10 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    fs.unlinkSync(lockFile());
    const lock = await waiting;
    await lock.release();
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it('takes over a lock nobody touched for 30 seconds, and keeps its own fresh', async () => {
    fs.writeFileSync(lockFile(), JSON.stringify({ pid: 1, hostname: 'elsewhere', startedAt: 'then' }));
    age(31_000);
    const lock = await acquireRepairLock(dir, { wait: false });
    expect(JSON.parse(fs.readFileSync(lockFile(), 'utf8')).pid).toBe(process.pid);
    age(25_000);
    await lock.heartbeat();
    expect(Date.now() - fs.statSync(lockFile()).mtimeMs).toBeLessThan(5_000);
    await expect(acquireRepairLock(dir, { wait: false })).rejects.toBeInstanceOf(RepairLockHeldError);
    await lock.release();
  });

  it('lets only one of two processes take over a stale lock', async () => {
    fs.writeFileSync(lockFile(), JSON.stringify({ pid: 1, hostname: 'elsewhere', startedAt: 'then' }));
    age(31_000);
    const results = await Promise.allSettled([
      acquireRepairLock(dir, { wait: false }),
      acquireRepairLock(dir, { wait: false }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      results.filter((r) => r.status === 'rejected').map((r) => (r as PromiseRejectedResult).reason)[0]
    ).toBeInstanceOf(RepairLockHeldError);
    await (
      results.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<{ release(): Promise<void> }>
    ).value.release();
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
