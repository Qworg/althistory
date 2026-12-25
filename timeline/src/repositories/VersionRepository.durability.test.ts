import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { VersionRepository, UnreadableVersionError } from './VersionRepository';
import { RequestBudget, runWithBudget } from '../utils/requestBudget';
import { openPack, readPackEnvelope, type PackContent, type PackEnvelope } from './treeStorage';

/**
 * The version store on a real directory, after a crash or alongside other
 * work: torn files, a stale head pointer, a collection during a commit (#57),
 * and packing that keeps up with a long history (#80).
 */
describe('VersionRepository durability', () => {
  let dir: string;
  let graphDir: string;
  let repository: VersionRepository;

  const addEvent = (id: string) =>
    repository.commit(
      'g1',
      { added: [{ type: 'event', id, data: { id, description: `Event ${id}` } }], modified: [], deleted: [] },
      'create',
      `Added ${id}`
    );

  beforeEach(async () => {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'version-durability-'));
    graphDir = path.join(dir, 'graphs', 'g1');
    repository = new VersionRepository({ dataDir: dir });
    await repository.initializeGraph('g1');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.promises.rm(dir, { recursive: true, force: true });
  });

  describe('a commit of many entities (#177, M5)', () => {
    const many = Array.from({ length: 200 }, (_, n) => ({
      type: 'event' as const,
      id: `e${n}`,
      data: { id: `e${n}`, description: `Event ${n}` },
    }));
    const commit = (onProgress?: (done: number, total: number) => void) =>
      repository.commit(
        'g1',
        { added: many, modified: [], deleted: [] },
        'create',
        'Many',
        undefined,
        undefined,
        undefined,
        {
          onProgress,
        }
      );

    it('writes several objects at once, each under its own id, and counts every one', async () => {
      let [writing, most] = [0, 0];
      const store = repository.storeObject.bind(repository);
      vi.spyOn(repository, 'storeObject').mockImplementation(async (...args) => {
        most = Math.max(most, ++writing);
        await new Promise((resolve) => setTimeout(resolve, 1));
        try {
          return await store(...args);
        } finally {
          writing--;
        }
      });
      const seen: number[] = [];
      const made = await commit((done) => seen.push(done));
      expect(most).toBeGreaterThan(8);
      expect(most).toBeLessThanOrEqual(32);
      // From none of them to all of them.
      expect(seen).toEqual([0, ...many.map((_, n) => n + 1)]);
      const { events } = await repository.checkout('g1', made.version);
      expect(Object.keys(events)).toHaveLength(200);
      for (const { id, data } of many) expect(events[id]).toMatchObject(data);
    });

    it('stops at the first that fails, with none still being written, and makes no version', async () => {
      const store = vi.spyOn(repository, 'storeObject');
      const cancelled = commit((done) => {
        if (done === 40) throw new Error('cancelled');
      });
      await expect(cancelled).rejects.toThrow('cancelled');
      expect(store.mock.calls.length).toBeLessThan(80);
      expect(await repository.getHeadIds('g1', 'event')).toEqual([]);
    });
  });

  describe('the head (#57)', () => {
    it('builds on the latest version when current.json is torn, never on an empty tree', async () => {
      for (let i = 0; i < 5; i++) await addEvent(`e${i}`);
      const currentPath = path.join(graphDir, 'current.json');
      const whole = await fs.promises.readFile(currentPath, 'utf-8');
      await fs.promises.writeFile(currentPath, whole.slice(0, Math.floor(whole.length / 2)));

      // A fresh repository: nothing of the head is kept in memory.
      repository = new VersionRepository({ dataDir: dir });
      await addEvent('e5');

      expect((await repository.getHeadIds('g1', 'event')).sort()).toEqual(['e0', 'e1', 'e2', 'e3', 'e4', 'e5']);
      expect(JSON.parse(await fs.promises.readFile(currentPath, 'utf-8')).treeHash).toBeTruthy();
    });

    it('builds on the latest version when current.json lags it (a crash between the two writes)', async () => {
      await addEvent('e0');
      const lagging = await fs.promises.readFile(path.join(graphDir, 'current.json'), 'utf-8');
      await addEvent('e1');
      // The ref of version 1 landed; the pointer still names version 0's tree.
      await fs.promises.writeFile(path.join(graphDir, 'current.json'), lagging);

      repository = new VersionRepository({ dataDir: dir });
      await addEvent('e2');

      expect((await repository.getHeadIds('g1', 'event')).sort()).toEqual(['e0', 'e1', 'e2']);
    });

    it('reads the head from the latest version when current.json is torn', async () => {
      await addEvent('e0');
      await fs.promises.writeFile(path.join(graphDir, 'current.json'), '{"treeHa');

      repository = new VersionRepository({ dataDir: dir });
      expect(await repository.getHeadIds('g1', 'event')).toEqual(['e0']);
      expect((await repository.getHeadCounts('g1')).events).toBe(1);
    });

    it('refuses to commit over a newest version it cannot read, rather than renumbering from 0', async () => {
      await addEvent('e0');
      await addEvent('e1');
      await fs.promises.writeFile(path.join(graphDir, 'versions', '1.json'), '{"graphId":"g1","vers');

      repository = new VersionRepository({ dataDir: dir });
      await expect(addEvent('e2')).rejects.toBeInstanceOf(UnreadableVersionError);
      // Version 0 is untouched.
      const first = JSON.parse(await fs.promises.readFile(path.join(graphDir, 'versions', '0.json'), 'utf-8'));
      expect(first.changes.added[0].id).toBe('e0');
    });

    it('never shows a reader a missing head while commits land', async () => {
      await addEvent('seed');
      let stop = false;
      let misses = 0;
      const reader = (async () => {
        while (!stop) {
          const ids = await repository.getHeadIds('g1', 'event');
          if (!ids.includes('seed')) misses++;
          await new Promise((resolve) => setImmediate(resolve));
        }
      })();
      for (let i = 0; i < 60; i++) await addEvent(`e${i}`);
      stop = true;
      await reader;
      expect(misses).toBe(0);
    });

    it('leaves no temporary files behind', async () => {
      for (let i = 0; i < 3; i++) await addEvent(`e${i}`);
      const all = [
        ...(await fs.promises.readdir(graphDir)),
        ...(await fs.promises.readdir(path.join(graphDir, 'objects'))),
        ...(await fs.promises.readdir(path.join(graphDir, 'versions'))),
      ];
      expect(all.filter((name) => name.endsWith('.tmp'))).toEqual([]);
    });
  });

  describe('garbage collection (#57)', () => {
    it('waits for a commit in flight instead of deleting the tree it has not named yet', async () => {
      await addEvent('e0');
      // Hold the commit between storing its tree and recording its version.
      let reachedGate!: () => void;
      const reached = new Promise<void>((resolve) => {
        reachedGate = resolve;
      });
      let openGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        openGate = resolve;
      });
      const proto = Object.getPrototypeOf(repository) as { storeVersionRef: (...args: unknown[]) => Promise<void> };
      const original = proto.storeVersionRef;
      vi.spyOn(proto, 'storeVersionRef').mockImplementation(async function (this: unknown, ...args: unknown[]) {
        reachedGate();
        await gate;
        return original.apply(this, args);
      });

      const commit = addEvent('e1');
      await reached;
      const collected = repository.gc('g1');
      // Give the collection every chance to run ahead of the commit.
      await new Promise((resolve) => setTimeout(resolve, 20));
      openGate();
      await commit;
      await collected;

      repository = new VersionRepository({ dataDir: dir });
      expect((await repository.getHeadIds('g1', 'event')).sort()).toEqual(['e0', 'e1']);
      const head = await repository.getHeadTree('g1');
      expect(head).not.toBeNull();
    });

    it('keeps the head tree of a graph that has no version yet', async () => {
      const before = await repository.getHeadTree('g1');
      await repository.gc('g1');
      repository = new VersionRepository({ dataDir: dir });
      expect((await repository.getHeadTree('g1'))?.hash).toBe(before?.hash);
    });

    describe('while the graph is written to (a large one takes seconds)', () => {
      type Private = {
        loadTree(graphId: string, hash: string, options?: object): Promise<unknown>;
        collect(graphId: string): Promise<unknown>;
      };
      /** Hold a collection once it has listed the files and the versions, and is reading what those name. */
      const holdCollection = () => {
        const proto = VersionRepository.prototype as unknown as Private;
        const original = proto.loadTree;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const reading = vi.fn();
        vi.spyOn(proto, 'loadTree').mockImplementation(async function (this: Private, ...args) {
          // Only what reads the trees one after another names the one before.
          if (args[2] && 'near' in args[2]) {
            reading();
            await gate;
          }
          return original.apply(this, args);
        });
        return { release, reached: () => vi.waitFor(() => expect(reading).toHaveBeenCalled()) };
      };
      /** The object of an event no version names, as an undone or a refused write leaves it. */
      const orphan = (id: string) =>
        repository.storeObject('g1', { type: 'event', data: { id, description: `Event ${id}` } });
      const objects = async () => (await fs.promises.readdir(path.join(graphDir, 'objects'))).length;
      const headEvents = async () => {
        const fresh = new VersionRepository({ dataDir: dir });
        const { version } = (await fresh.getLatestVersion('g1'))!;
        return Object.keys((await fresh.checkout('g1', version, { strict: true })).events).sort();
      };

      it('holds no write up while it reads, and keeps an unused object that a write takes up meanwhile', async () => {
        await addEvent('e0');
        await orphan('late');
        await orphan('unused');
        const { release, reached } = holdCollection();
        const collected = repository.gc('g1');
        await reached();
        await addEvent('late');
        await addEvent('later');
        release();
        expect((await collected).removedObjects).toBeGreaterThan(0);
        expect(await headEvents()).toEqual(['e0', 'late', 'later']);
        expect(fs.existsSync(path.join(graphDir, 'objects', `${await orphan('unused')}.json`))).toBe(true);
        expect((await repository.gc('g1')).removedObjects).toBe(1);
      });

      it('lets a write in between two steps of the removal', async () => {
        await addEvent('e0');
        const ids = Array.from({ length: 40 }, (_, i) => `x${i}`);
        for (const id of ids) await orphan(id);
        const before = await objects();
        const unlink = fs.promises.unlink.bind(fs.promises);
        const removed = vi.spyOn(fs.promises, 'unlink').mockImplementation(async (file) => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return unlink(file);
        });
        const collected = repository.gc('g1');
        await vi.waitFor(() => expect(removed).toHaveBeenCalled());
        for (const id of ids.slice(-3)) await addEvent(id);
        expect(removed.mock.calls.length).toBeLessThan(ids.length - 3);
        await collected;
        expect(await headEvents()).toEqual(['e0', ...ids.slice(-3)].sort());
        expect(await objects()).toBeLessThan(before);
      });

      it('runs once for all who ask meanwhile, to its end though the first of them gave up', async () => {
        await addEvent('e0');
        await orphan('unused');
        const collect = vi.spyOn(VersionRepository.prototype as unknown as Private, 'collect');
        const { release, reached } = holdCollection();
        const budget = new RequestBudget(60_000, () => undefined);
        const first = runWithBudget(budget, () => repository.gc('g1'));
        await reached();
        budget.expireNow();
        budget.abandon();
        const second = new VersionRepository({ dataDir: dir }).gc('g1');
        release();
        expect(await second).toEqual(await first);
        expect(collect).toHaveBeenCalledTimes(1);
        await repository.gc('g1');
        expect(collect).toHaveBeenCalledTimes(2);
      });

      it('packs the versions due only once it is done, and they are not forgotten', async () => {
        repository = new VersionRepository({ dataDir: dir, packThreshold: 5 });
        for (let i = 0; i < 9; i++) await addEvent(`e${i}`);
        await repository.waitForPacking('g1');
        const packs = async () => (await fs.promises.readdir(path.join(graphDir, 'packs'))).length;
        const already = await packs();
        const { release, reached } = holdCollection();
        const collected = repository.gc('g1');
        await reached();
        await addEvent('e9');
        await addEvent('e10');
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(await packs()).toBe(already);
        release();
        await collected;
        await vi.waitFor(async () => expect(await packs()).toBe(already + 1));
        await repository.waitForPacking('g1');
        expect(await headEvents()).toHaveLength(11);
      });
    });

    it('refuses to collect when a version cannot be read', async () => {
      await addEvent('e0');
      await addEvent('e1');
      await fs.promises.writeFile(path.join(graphDir, 'versions', '0.json'), '{');
      const objectsBefore = (await fs.promises.readdir(path.join(graphDir, 'objects'))).length;
      await expect(repository.gc('g1')).rejects.toBeInstanceOf(UnreadableVersionError);
      expect((await fs.promises.readdir(path.join(graphDir, 'objects'))).length).toBe(objectsBefore);
    });
  });

  describe('packing (#80)', () => {
    const packsOf = async (): Promise<Array<{ file: string; pack: PackEnvelope & PackContent; size: number }>> => {
      const files = await fs.promises.readdir(path.join(graphDir, 'packs'));
      return Promise.all(
        files.map(async (file) => {
          const text = await fs.promises.readFile(path.join(graphDir, 'packs', file), 'utf-8');
          const envelope = readPackEnvelope(text);
          return { file, pack: { ...envelope, ...(await openPack(envelope)) }, size: text.length };
        })
      );
    };

    beforeEach(async () => {
      repository = new VersionRepository({ dataDir: dir, packThreshold: 5 });
    });

    /** Commit, then wait for the pack it set off (packing runs in the background). */
    const addEventPacked = async (id: string) => {
      const ref = await addEvent(id);
      await repository.waitForPacking('g1');
      return ref;
    };

    it('packs each version once, in packs whose ranges do not overlap', async () => {
      for (let i = 0; i < 31; i++) await addEventPacked(`e${i}`);

      const packs = await packsOf();
      const ranges = packs.map(({ pack }) => pack.versionRange).sort((a, b) => a.start - b.start);
      expect(ranges).toEqual([
        { start: 0, end: 0 },
        { start: 1, end: 5 },
        { start: 6, end: 10 },
        { start: 11, end: 15 },
        { start: 16, end: 20 },
        { start: 21, end: 25 },
      ]);
      const packedVersions = packs.flatMap(({ pack }) => pack.versions.map((v) => v.version)).sort((a, b) => a - b);
      expect(packedVersions).toEqual(Array.from({ length: 26 }, (_, i) => i));
      const packedTrees = packs.flatMap(({ pack }) => Object.keys(pack.trees));
      expect(new Set(packedTrees).size).toBe(packedTrees.length);

      // Every version still reads back, packed or loose.
      for (let v = 0; v <= 30; v++) {
        const data = await repository.checkout('g1', v);
        expect(Object.keys(data.events)).toHaveLength(v + 1);
      }
    });

    it('removes the loose copies a pack holds, but keeps what the head still names loose', async () => {
      for (let i = 0; i < 11; i++) await addEventPacked(`e${i}`);
      const objects = new Set(
        (await fs.promises.readdir(path.join(graphDir, 'objects'))).map((f) => f.replace('.json', ''))
      );
      const packs = await packsOf();
      const packedTrees = packs.flatMap(({ pack }) => Object.keys(pack.trees));
      // A packed version's tree is not the head's, and is now only in its pack.
      for (const hash of packedTrees) expect(objects.has(hash)).toBe(false);
      // The head and everything it names are loose: reading it touches no pack.
      const head = await repository.getHeadTree('g1');
      expect(objects.has(head!.hash)).toBe(true);
      for (const hash of Object.values(head!.tree.events)) expect(objects.has(hash)).toBe(true);
      // Versions 0..5 are packed; their files are gone.
      const loose = (await fs.promises.readdir(path.join(graphDir, 'versions'))).sort(
        (a, b) => parseInt(a) - parseInt(b)
      );
      expect(loose[0]).toBe('6.json');
    });

    it('removes the packs a wider pack supersedes (what packing from 0 every time left behind)', async () => {
      repository = new VersionRepository({ dataDir: dir, packThreshold: 1000 });
      for (let i = 0; i < 11; i++) await addEvent(`e${i}`);
      // Two packs as the old code wrote them: unnamed ranges, the second holding the first.
      await repository.packVersions('g1', 0, 3);
      const [first] = await fs.promises.readdir(path.join(graphDir, 'packs'));
      await fs.promises.rename(
        path.join(graphDir, 'packs', first),
        path.join(graphDir, 'packs', 'pack_1700000000000_legacy.json')
      );
      repository = new VersionRepository({ dataDir: dir, packThreshold: 1000 });
      await repository.packVersions('g1', 0, 6);

      const packs = await packsOf();
      expect(packs.map(({ pack }) => pack.versionRange)).toEqual([{ start: 0, end: 6 }]);
      for (let v = 0; v <= 10; v++) {
        expect(Object.keys((await repository.checkout('g1', v)).events)).toHaveLength(v + 1);
      }
    });

    it('lets other commits through while a pack is built', async () => {
      for (let i = 0; i < 5; i++) await addEvent(`e${i}`);
      // Hold the pack while it reads the versions it packs.
      let openGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        openGate = resolve;
      });
      let reachedGate!: () => void;
      const reached = new Promise<void>((resolve) => {
        reachedGate = resolve;
      });
      const proto = Object.getPrototypeOf(repository) as { buildPack: (...args: unknown[]) => Promise<unknown> };
      const original = proto.buildPack;
      vi.spyOn(proto, 'buildPack').mockImplementation(async function (this: unknown, ...args: unknown[]) {
        reachedGate();
        await gate;
        return original.apply(this, args);
      });
      // Version 5 sets off the pack of version 0, and is answered without waiting for it.
      expect((await addEvent('e5')).version).toBe(5);
      await reached;
      // The pack holds no lock while it is built: another commit lands meanwhile.
      const next = await addEvent('e6');
      expect(next.version).toBe(6);
      openGate();
      await repository.waitForPacking('g1');
      expect((await repository.getHeadIds('g1', 'event')).sort()).toEqual(['e0', 'e1', 'e2', 'e3', 'e4', 'e5', 'e6']);
      expect((await packsOf()).map(({ pack }) => pack.versionRange)).toEqual([{ start: 0, end: 0 }]);
    });

    it('records the version even when the pack fails', async () => {
      for (let i = 0; i < 5; i++) await addEvent(`e${i}`);
      vi.spyOn(repository, 'packVersions').mockRejectedValueOnce(new Error('disk full'));
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const ref = await addEventPacked('e5');
      expect(ref.version).toBe(5);
      expect(logged).toHaveBeenCalled();
      expect(await repository.getHeadIds('g1', 'event')).toHaveLength(6);
    });
  });

  describe('review 1', () => {
    const transientOnce = (method: 'readdir' | 'readFile', endsWith: string) => {
      const real = fs.promises[method] as (...args: unknown[]) => Promise<unknown>;
      let failed = false;
      vi.spyOn(fs.promises, method).mockImplementation((async (target: unknown, ...rest: unknown[]) => {
        if (!failed && String(target).endsWith(endsWith)) {
          failed = true;
          throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
        }
        return real(target, ...rest);
      }) as never);
      return () => failed;
    };

    it('shares one commit lock between repositories on one directory: a GC through one waits for a commit through another', async () => {
      await addEvent('a');
      const collector = new VersionRepository({ dataDir: dir });
      let openGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        openGate = resolve;
      });
      let reachedRef!: () => void;
      const reached = new Promise<void>((resolve) => {
        reachedRef = resolve;
      });
      const proto = Object.getPrototypeOf(repository) as { storeVersionRef: (...args: unknown[]) => Promise<void> };
      const original = proto.storeVersionRef;
      vi.spyOn(proto, 'storeVersionRef').mockImplementationOnce(async function (this: unknown, ...args: unknown[]) {
        reachedRef();
        await gate;
        return original.apply(this, args);
      });
      const commit = addEvent('b');
      await reached;
      const gc = collector.gc('g1');
      await new Promise((resolve) => setTimeout(resolve, 20));
      openGate();
      await commit;
      await gc;
      const head = await new VersionRepository({ dataDir: dir }).checkout('g1', 1, { strict: true } as never);
      expect(Object.keys(head.events).sort()).toEqual(['a', 'b']);
    });

    it('refuses to collect when the versions directory cannot be listed, rather than take it for none', async () => {
      for (let i = 0; i < 3; i++) await addEvent(`e${i}`);
      const real = fs.promises.readdir as (...args: unknown[]) => Promise<unknown>;
      vi.spyOn(fs.promises, 'readdir').mockImplementation((async (target: unknown, ...rest: unknown[]) => {
        if (String(target).endsWith(`${path.sep}versions`))
          throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
        return real(target, ...rest);
      }) as never);
      await expect(repository.gc('g1')).rejects.toThrow('EMFILE');
      vi.restoreAllMocks();
      expect(Object.keys((await new VersionRepository({ dataDir: dir }).checkout('g1', 2)).events)).toHaveLength(3);
    });

    it('refuses to commit when the versions directory cannot be listed, rather than number the commit 0', async () => {
      for (let i = 0; i < 3; i++) await addEvent(`e${i}`);
      const first = JSON.stringify(await repository.getVersionRef('g1', 0));
      transientOnce('readdir', `${path.sep}versions`);
      await expect(addEvent('x')).rejects.toThrow('EMFILE');
      vi.restoreAllMocks();
      expect(JSON.stringify(await repository.getVersionRef('g1', 0))).toBe(first);
      expect((await addEvent('y')).version).toBe(3);
    });

    it('leaves a version that cannot be read loose, and packs the readable runs on either side of it (review 2)', async () => {
      repository = new VersionRepository({ dataDir: dir, packThreshold: 10 });
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      for (let i = 0; i < 20; i++) await addEvent(`e${i}`);
      transientOnce('readFile', `${path.sep}versions${path.sep}5.json`);
      await addEvent('e20'); // version 20: packs 1..10
      await repository.waitForPacking('g1');
      vi.restoreAllMocks();
      expect(await new VersionRepository({ dataDir: dir }).getVersionRef('g1', 5)).not.toBeNull();
      // Version 10 packed version 0; then 1..4 and 6..10 were packed, and 5 stays loose.
      expect(
        (await fs.promises.readdir(path.join(graphDir, 'packs'))).map((file) => file.split('_')[1]).sort()
      ).toEqual(['v0-0', 'v1-4', 'v6-10']);
      for (let v = 1; v <= 10; v++) expect(fs.existsSync(path.join(graphDir, 'versions', `${v}.json`))).toBe(v === 5);
      for (let v = 0; v <= 20; v++) expect((await repository.getVersionRef('g1', v))?.version).toBe(v);
    });

    it('keeps packing past a damaged version, and says how to recover from it (review 2)', async () => {
      repository = new VersionRepository({ dataDir: dir, packThreshold: 5 });
      const errors: string[] = [];
      vi.spyOn(console, 'error').mockImplementation((message: unknown) => {
        errors.push(String(message));
      });
      for (let i = 0; i < 3; i++) await addEvent(`e${i}`);
      fs.writeFileSync(path.join(graphDir, 'versions', '1.json'), '{"torn');
      for (let i = 3; i < 40; i++) {
        await addEvent(`e${i}`);
        await repository.waitForPacking('g1');
      }
      vi.restoreAllMocks();
      // Only the damaged version and those not yet due stay loose.
      const loose = (await fs.promises.readdir(path.join(graphDir, 'versions')))
        .map((file) => parseInt(file, 10))
        .sort((x, y) => x - y);
      expect(loose).toEqual([1, 31, 32, 33, 34, 35, 36, 37, 38, 39]);
      expect(
        errors.some(
          (message) =>
            message.includes('versions/1.json back from a backup') &&
            message.includes('only version 1 cannot be opened')
        )
      ).toBe(true);
      const gc = await repository.gc('g1').then(
        () => null,
        (error: unknown) => error
      );
      expect(gc).toBeInstanceOf(UnreadableVersionError);
      expect((gc as UnreadableVersionError).damaged).toBe(true);
      // Moved out: the gap is skipped, commits and GC go on, history keeps the rest.
      fs.renameSync(path.join(graphDir, 'versions', '1.json'), path.join(dir, 'moved-1.json'));
      expect((await addEvent('e40')).version).toBe(40);
      await repository.gc('g1');
      const history = await repository.getVersionHistory('g1', 100);
      expect(history.total).toBe(40);
      expect(history.versions.map((v) => v.version)).not.toContain(1);
    });

    it('does not advise moving a version out when reading it failed for another reason (review 2)', async () => {
      for (let i = 0; i < 3; i++) await addEvent(`e${i}`);
      const denied = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      const realRead = fs.promises.readFile;
      vi.spyOn(fs.promises, 'readFile').mockImplementation(((file: fs.PathLike, ...rest: unknown[]) =>
        String(file).endsWith(`${path.sep}versions${path.sep}2.json`)
          ? Promise.reject(denied)
          : (realRead as (...args: unknown[]) => Promise<unknown>)(file, ...rest)) as typeof fs.promises.readFile);
      const error = await addEvent('x').then(
        () => null,
        (failure: unknown) => failure
      );
      vi.restoreAllMocks();
      expect(error).toBeInstanceOf(UnreadableVersionError);
      expect((error as UnreadableVersionError).damaged).toBe(false);
      expect((error as Error).message).toContain('EACCES');
      expect((error as Error).message).toContain('do not move it');
      expect((error as Error).message).not.toContain('out of the data directory');
    });

    it('removes the own files of versions a pack holds instead of packing them again (review 2)', async () => {
      repository = new VersionRepository({ dataDir: dir, packThreshold: 5 });
      for (let i = 0; i < 11; i++) {
        await addEvent(`e${i}`);
        await repository.waitForPacking('g1');
      }
      // What a crash part-way through removing a pack's sources leaves: some of them still there.
      const packed = (await fs.promises.readdir(path.join(graphDir, 'packs'))).find((file) =>
        file.startsWith('pack_v1-5_')
      )!;
      const pack = JSON.parse(fs.readFileSync(path.join(graphDir, 'packs', packed), 'utf-8')) as {
        versions: Array<{ version: number }>;
      };
      for (const version of pack.versions.filter((v) => v.version >= 3)) {
        fs.writeFileSync(path.join(graphDir, 'versions', `${version.version}.json`), JSON.stringify(version));
      }
      for (let i = 11; i < 16; i++) {
        await addEvent(`e${i}`);
        await repository.waitForPacking('g1');
      }
      const packs = (await fs.promises.readdir(path.join(graphDir, 'packs'))).map((file) => file.split('_')[1]).sort();
      expect(packs).toEqual(['v0-0', 'v1-5', 'v6-10']);
      for (const v of [3, 4, 5]) expect(fs.existsSync(path.join(graphDir, 'versions', `${v}.json`))).toBe(false);
      const history = await repository.getVersionHistory('g1', 100);
      expect(history.total).toBe(16);
      expect(history.versions.map((v) => v.version)).toEqual(Array.from({ length: 16 }, (_, i) => 15 - i));
    });

    it('shares one lock between repositories built before and after their data directory is made under a symlink (review 2)', async () => {
      const target = path.join(dir, 'target');
      fs.mkdirSync(target);
      fs.symlinkSync(target, path.join(dir, 'link'));
      const dataDir = path.join(dir, 'link', 'data');
      const before = new VersionRepository({ dataDir });
      fs.mkdirSync(dataDir);
      const after = new VersionRepository({ dataDir: path.join(target, 'data') });
      await before.initializeGraph('g');
      const versions = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          (i % 2 ? before : after)
            .commit('g', { added: [{ type: 'event', id: `e${i}`, data: { i } }], modified: [], deleted: [] }, 'create')
            .then((ref) => ref.version)
        )
      );
      expect(versions.sort((x, y) => x - y)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
      expect((await before.getHeadIds('g', 'event')).length).toBe(10);
    });

    it('keeps a loose version a pack holds a different record of, and the head (review 3)', async () => {
      repository = new VersionRepository({ dataDir: dir, packThreshold: 5 });
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      for (let i = 0; i < 11; i++) {
        await addEvent(`e${i}`);
        await repository.waitForPacking('g1');
      }
      // A version 3 numbered over the packed one (a store from before #57), not a leftover of the pack.
      const packed = (await fs.promises.readdir(path.join(graphDir, 'packs'))).find((file) =>
        file.startsWith('pack_v1-5_')
      )!;
      const pack = JSON.parse(fs.readFileSync(path.join(graphDir, 'packs', packed), 'utf-8')) as {
        versions: Array<{ version: number; timestamp: string }>;
      };
      const other = { ...pack.versions.find((v) => v.version === 3)!, timestamp: '1999-01-01T00:00:00.000Z' };
      fs.writeFileSync(path.join(graphDir, 'versions', '3.json'), JSON.stringify(other));
      for (let i = 11; i < 16; i++) {
        await addEvent(`e${i}`);
        await repository.waitForPacking('g1');
      }
      expect(fs.existsSync(path.join(graphDir, 'versions', '3.json'))).toBe(true);
      expect((await repository.getVersionRef('g1', 3))?.timestamp).toBe('1999-01-01T00:00:00.000Z');
    });

    it('lists and counts in the history only what is a version record (review 3)', async () => {
      for (let i = 0; i < 4; i++) await addEvent(`e${i}`);
      fs.writeFileSync(path.join(graphDir, 'versions', '1.json'), 'null');
      fs.writeFileSync(path.join(graphDir, 'versions', '2.json'), '{}');
      const history = await repository.getVersionHistory('g1', 100);
      expect(history.versions.map((v) => v.version)).toEqual([3, 0]);
      expect(history.total).toBe(2);
    });

    it('says a listed version that vanished is to be retried, not moved (review 3)', async () => {
      for (let i = 0; i < 3; i++) await addEvent(`e${i}`);
      const gone = Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
      const realRead = fs.promises.readFile;
      vi.spyOn(fs.promises, 'readFile').mockImplementation(((file: fs.PathLike, ...rest: unknown[]) =>
        String(file).endsWith(`${path.sep}versions${path.sep}2.json`)
          ? Promise.reject(gone)
          : (realRead as (...args: unknown[]) => Promise<unknown>)(file, ...rest)) as typeof fs.promises.readFile);
      const error = await addEvent('x').then(
        () => null,
        (failure: unknown) => failure
      );
      vi.restoreAllMocks();
      expect(error).toBeInstanceOf(UnreadableVersionError);
      expect((error as Error).message).toContain('vanished');
      expect((error as Error).message).not.toContain('out of the data directory');
    });

    it('reads the head from the latest version when current.json lags it', async () => {
      await addEvent('a');
      const lagging = await fs.promises.readFile(path.join(graphDir, 'current.json'), 'utf-8');
      await repository.commit(
        'g1',
        { added: [{ type: 'pressure', id: 'p', data: { id: 'p' } }], modified: [], deleted: [] },
        'create'
      );
      await fs.promises.writeFile(path.join(graphDir, 'current.json'), lagging);
      const fresh = new VersionRepository({ dataDir: dir });
      expect(await fresh.getHeadIds('g1', 'pressure')).toEqual(['p']);
      expect((await fresh.getHeadCounts('g1')).pressures).toBe(1);
      expect(Object.keys(await fresh.getHeadEntities('g1', 'pressure', ['p']))).toEqual(['p']);
    });

    it('does not make again the directory of a graph deleted while its pack was built', async () => {
      repository = new VersionRepository({ dataDir: dir, packThreshold: 5 });
      for (let i = 0; i < 5; i++) await addEvent(`e${i}`);
      let openGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        openGate = resolve;
      });
      const proto = Object.getPrototypeOf(repository) as { buildPack: (...args: unknown[]) => Promise<unknown> };
      const original = proto.buildPack;
      vi.spyOn(proto, 'buildPack').mockImplementationOnce(async function (this: unknown, ...args: unknown[]) {
        const pack = await original.apply(this, args);
        await gate;
        return pack;
      });
      await addEvent('e5');
      await repository.deleteGraph('g1');
      openGate();
      await repository.waitForPacking('g1');
      expect(fs.existsSync(graphDir)).toBe(false);
    });

    it('cleans temporary files a crash left, and never reads one as a pack', async () => {
      await addEvent('a');
      const old = new Date(Date.now() - 60 * 60 * 1000);
      const leftovers = [
        path.join(graphDir, 'objects', 'abc.json.1.2.x.tmp'),
        path.join(graphDir, 'versions', '7.json.1.2.x.tmp'),
        path.join(graphDir, 'packs', 'pack_v0-9_1_x.json.1.2.x.tmp'),
      ];
      for (const file of leftovers) {
        await fs.promises.writeFile(file, '{"versionRange": {"start": 0, "end": 9}, "versions": [{"version": 0');
        await fs.promises.utimes(file, old, old);
      }
      // A fresh one belongs to a write in flight and stays.
      const fresh = path.join(graphDir, 'objects', 'def.json.1.2.y.tmp');
      await fs.promises.writeFile(fresh, '{');
      expect(await repository.getVersionRef('g1', 0)).not.toBeNull();
      await repository.gc('g1');
      for (const file of leftovers) expect(fs.existsSync(file)).toBe(false);
      expect(fs.existsSync(fresh)).toBe(true);
    });
  });
});
