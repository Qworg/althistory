import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { VersionRepository, UnreadableVersionError } from './VersionRepository';
import type { PackFile } from '../models/Graph';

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
    repository.commit('g1', { added: [{ type: 'event', id, data: { id, description: `Event ${id}` } }], modified: [], deleted: [] }, 'create', `Added ${id}`);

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
      const reached = new Promise<void>((resolve) => { reachedGate = resolve; });
      let openGate!: () => void;
      const gate = new Promise<void>((resolve) => { openGate = resolve; });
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
    const packsOf = async (): Promise<Array<{ file: string; pack: PackFile; size: number }>> => {
      const files = await fs.promises.readdir(path.join(graphDir, 'packs'));
      return Promise.all(
        files.map(async (file) => {
          const text = await fs.promises.readFile(path.join(graphDir, 'packs', file), 'utf-8');
          return { file, pack: JSON.parse(text) as PackFile, size: text.length };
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
      const objects = new Set((await fs.promises.readdir(path.join(graphDir, 'objects'))).map((f) => f.replace('.json', '')));
      const packs = await packsOf();
      const packedTrees = packs.flatMap(({ pack }) => Object.keys(pack.trees));
      // A packed version's tree is not the head's, and is now only in its pack.
      for (const hash of packedTrees) expect(objects.has(hash)).toBe(false);
      // The head and everything it names are loose: reading it touches no pack.
      const head = await repository.getHeadTree('g1');
      expect(objects.has(head!.hash)).toBe(true);
      for (const hash of Object.values(head!.tree.events)) expect(objects.has(hash)).toBe(true);
      // Versions 0..5 are packed; their files are gone.
      const loose = (await fs.promises.readdir(path.join(graphDir, 'versions'))).sort((a, b) => parseInt(a) - parseInt(b));
      expect(loose[0]).toBe('6.json');
    });

    it('removes the packs a wider pack supersedes (what packing from 0 every time left behind)', async () => {
      repository = new VersionRepository({ dataDir: dir, packThreshold: 1000 });
      for (let i = 0; i < 11; i++) await addEvent(`e${i}`);
      // Two packs as the old code wrote them: unnamed ranges, the second holding the first.
      await repository.packVersions('g1', 0, 3);
      const [first] = await fs.promises.readdir(path.join(graphDir, 'packs'));
      await fs.promises.rename(path.join(graphDir, 'packs', first), path.join(graphDir, 'packs', 'pack_1700000000000_legacy.json'));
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
      const gate = new Promise<void>((resolve) => { openGate = resolve; });
      let reachedGate!: () => void;
      const reached = new Promise<void>((resolve) => { reachedGate = resolve; });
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
      const gate = new Promise<void>((resolve) => { openGate = resolve; });
      let reachedRef!: () => void;
      const reached = new Promise<void>((resolve) => { reachedRef = resolve; });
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
        if (String(target).endsWith(`${path.sep}versions`)) throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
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

    it('packs nothing, and deletes no version file, when a version of the range cannot be read', async () => {
      repository = new VersionRepository({ dataDir: dir, packThreshold: 10 });
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      for (let i = 0; i < 20; i++) await addEvent(`e${i}`);
      transientOnce('readFile', `${path.sep}versions${path.sep}5.json`);
      await addEvent('e20'); // version 20: packs 0..10
      await repository.waitForPacking('g1');
      vi.restoreAllMocks();
      expect(await new VersionRepository({ dataDir: dir }).getVersionRef('g1', 5)).not.toBeNull();
      // Version 10 packed version 0; the pack of 1..10 was not written, and its versions stay loose.
      expect((await fs.promises.readdir(path.join(graphDir, 'packs'))).map((file) => file.split('_')[1])).toEqual(['v0-0']);
      for (let v = 1; v <= 10; v++) expect(fs.existsSync(path.join(graphDir, 'versions', `${v}.json`))).toBe(true);
    });

    it('reads the head from the latest version when current.json lags it', async () => {
      await addEvent('a');
      const lagging = await fs.promises.readFile(path.join(graphDir, 'current.json'), 'utf-8');
      await repository.commit('g1', { added: [{ type: 'pressure', id: 'p', data: { id: 'p' } }], modified: [], deleted: [] }, 'create');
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
      const gate = new Promise<void>((resolve) => { openGate = resolve; });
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
