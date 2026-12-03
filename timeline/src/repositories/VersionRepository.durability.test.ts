import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { VersionRepository, UnreadableVersionError } from './VersionRepository';

/**
 * The version store on a real directory, after a crash or alongside other
 * work: torn files, a stale head pointer, a collection during a commit (#57).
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
});
