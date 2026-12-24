import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import type { EntityType, TreeObject } from '../models/Graph';
import { decodeTreeFile } from './treeStorage';
import { EntityChanges, ResolvedGraphData, VersionRepository } from './VersionRepository';

/**
 * How versions are kept on disk: trees as differences from an earlier whole
 * one, packs compressed. Whatever the files look like, every version must read
 * exactly as it was recorded and keep the name (tree hash) it always had.
 */

const KINDS: Array<[EntityType, keyof TreeObject]> = [
  ['event', 'events'],
  ['arc', 'arcs'],
  ['relationship', 'relationships'],
  ['pressure', 'pressures'],
];
const kindOf = (type: EntityType) => KINDS.find(([name]) => name === type)![1];
const sha = (value: unknown) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Numbers from 0 to 1, the same ones for the same seed. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
}

/** A plain copy of a graph kept beside the store: its data, and its tree as the store has always built it. */
class Plain {
  data: ResolvedGraphData = { events: {}, arcs: {}, relationships: {}, pressures: {} };
  tree: TreeObject = { events: {}, arcs: {}, relationships: {}, pressures: {} };
  readonly versions: Array<{ data: ResolvedGraphData; treeHash: string }> = [];

  apply(changes: EntityChanges): void {
    for (const { type, id, data } of [...changes.added, ...changes.modified]) {
      this.data[kindOf(type)][id] = data;
      this.tree[kindOf(type)][id] = sha({ type, data });
    }
    for (const { type, id } of changes.deleted) {
      delete this.data[kindOf(type)][id];
      delete this.tree[kindOf(type)][id];
    }
    this.versions.push({ data: copy(this.data), treeHash: sha(this.tree) });
  }
}

const event = (id: string, note: string) => ({
  type: 'event' as const,
  id,
  data: { id, description: `Event ${id}, ${note}`, timestamp: '1200-01-01T00:00:00.000Z' },
});
const changes = (some: Partial<EntityChanges>): EntityChanges => ({ added: [], modified: [], deleted: [], ...some });

describe('VersionRepository storage', () => {
  let dir: string;
  let graphDir: string;
  let plain: Plain;

  const open = (packThreshold = 1000) => new VersionRepository({ dataDir: dir, packThreshold });
  const objectFile = (name: string) => path.join(graphDir, 'objects', name);
  const treeFiles = () => fs.readdirSync(path.join(graphDir, 'objects')).filter((file) => file.endsWith('.tree'));

  const commit = async (repository: VersionRepository, change: Partial<EntityChanges>) => {
    const whole = changes(change);
    const ref = await repository.commit('g', whole, 'update');
    plain.apply(whole);
    await repository.waitForPacking('g');
    return ref;
  };
  const edit = (repository: VersionRepository, note: string, id = 'e3') =>
    commit(repository, { modified: [event(id, note)] });

  /** A graph whose tree is far too large to be stored whole for each edit. */
  const seed = async (repository: VersionRepository, size = 100) => {
    await repository.initializeGraph('g');
    await commit(repository, { added: Array.from({ length: size }, (_, i) => event(`e${i}`, 'as written')) });
  };

  /**
   * Read every version in a repository with nothing in memory, and compare it
   * whole (those before version `whole` by their tree only); the versions
   * that cannot be read.
   */
  const readAll = async ({ whole = 0 }: { whole?: number } = {}): Promise<Map<number, string>> => {
    const failed = new Map<number, string>();
    for (const [version, expected] of plain.versions.entries()) {
      const repository = open();
      const ref = await repository.getVersionRef('g', version);
      if (ref) expect(ref.treeHash).toBe(expected.treeHash);
      try {
        if (version < whole) {
          await repository.checkoutSelected('g', version, {});
          expect(sha(await repository.getTree('g', expected.treeHash))).toBe(expected.treeHash);
          continue;
        }
        const data = await repository.checkout('g', version, { strict: true });
        // As text: the order of the entities is part of a version too.
        expect(JSON.stringify(data)).toBe(JSON.stringify(expected.data));
      } catch (error) {
        if ((error as Error).name === 'AssertionError') throw error;
        failed.set(version, (error as Error).message);
      }
    }
    return failed;
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'version-storage-'));
    graphDir = path.join(dir, 'graphs', 'g');
    plain = new Plain();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('a store an older release wrote', () => {
    interface Fixture {
      files: Record<string, string>;
      expected: Array<{ version: number; treeHash: string; data: ResolvedGraphData }>;
    }
    /** Written by the version store of c856734: 34 versions, whole trees, three packs. */
    const fixture = JSON.parse(
      zlib
        .gunzipSync(fs.readFileSync(path.join(__dirname, 'fixtures', 'version-store-before-deltas.json.gz')))
        .toString('utf-8')
    ) as Fixture;

    const filesNow = () => {
      const files: Record<string, string> = {};
      const walk = (at: string) => {
        for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
          const file = path.join(at, entry.name);
          if (entry.isDirectory()) walk(file);
          else files[path.relative(graphDir, file).split(path.sep).join('/')] = fs.readFileSync(file, 'utf-8');
        }
      };
      walk(graphDir);
      return files;
    };

    beforeEach(() => {
      for (const [name, content] of Object.entries(fixture.files)) {
        fs.mkdirSync(path.dirname(path.join(graphDir, name)), { recursive: true });
        fs.writeFileSync(path.join(graphDir, name), content);
      }
      for (const { data, treeHash } of fixture.expected) plain.versions.push({ data, treeHash });
      plain.data = copy(plain.versions[plain.versions.length - 1].data);
      const head = plain.versions[plain.versions.length - 1].treeHash;
      plain.tree = JSON.parse(fixture.files[`objects/${head}.json`]) as TreeObject;
    });

    it('reads as before, and reading it changes no file', async () => {
      expect(await readAll()).toEqual(new Map());
      const history = await open().getVersionHistory('g', 1000);
      expect(history.total).toBe(34);
      expect(history.versions.map(({ treeHash }) => treeHash)).toEqual(
        fixture.expected.map(({ treeHash }) => treeHash).reverse()
      );
      expect(filesNow()).toEqual(fixture.files);
    });

    it('goes on with new versions beside the old, through packing and collection', async () => {
      const repository = open(10);
      for (let i = 0; i < 40; i++) {
        const ids = Object.keys(plain.data.events);
        await edit(repository, `edit ${i}`, ids[(i * 7) % ids.length]);
      }
      expect(await readAll()).toEqual(new Map());
      // The old packs are as they were; the versions since are in new ones.
      const now = filesNow();
      for (const name of Object.keys(fixture.files).filter((file) => file.startsWith('packs/'))) {
        expect(now[name]).toBe(fixture.files[name]);
      }
      expect(Object.keys(now).filter((file) => file.startsWith('packs/')).length).toBeGreaterThan(5);
      await repository.gc('g');
      expect(await readAll()).toEqual(new Map());
      expect((await open().rollback('g', 5)).treeHash).toBeTruthy();
      expect(JSON.stringify((await open().checkout('g', 74)).events)).toHaveLength(
        JSON.stringify(plain.versions[5].data.events).length
      );
    });
  });

  describe('random histories', () => {
    it.each([1, 2, 3, 4, 5, 6])(
      'gives back every version exactly, and names it as before (seed %i)',
      async (start) => {
        const next = random(start * 7919);
        const pick = <T>(from: T[]): T => from[Math.floor(next() * from.length)];
        let repository = open(12);
        await seed(repository, start % 2 ? 90 : 20);
        let made = 0;
        for (let step = 0; step < 90; step++) {
          const ids = Object.keys(plain.data.events);
          const roll = next();
          if (roll < 0.5) await edit(repository, `step ${step}`, pick(ids));
          else if (roll < 0.62) {
            // Ids like "17" come first in any JS object, wherever they were added.
            const id = next() < 0.5 ? `n${made++}` : String(made++);
            await commit(repository, { added: [event(id, 'new')] });
          } else if (roll < 0.72) await commit(repository, { deleted: [{ type: 'event', id: pick(ids) }] });
          else if (roll < 0.8) {
            // Deleted, then added again as it was: the same entries in another order are another tree.
            const id = pick(ids);
            const data = plain.data.events[id];
            await commit(repository, { deleted: [{ type: 'event', id }] });
            await commit(repository, { added: [{ type: 'event', id, data }] });
          } else if (roll < 0.86) {
            const link = `${pick(ids)}->${pick(ids)}`;
            await commit(repository, {
              added: [
                { type: 'relationship', id: link, data: { id: link, step } },
                { type: 'arc', id: `a${step}`, data: { id: `a${step}` } },
                { type: 'pressure', id: `p${step}`, data: { id: `p${step}` } },
              ],
            });
          } else if (roll < 0.92) {
            await commit(repository, {
              modified: ids.filter(() => next() < 0.4).map((id) => event(id, `all ${step}`)),
            });
          } else if (roll < 0.96) {
            const target = Math.floor(next() * plain.versions.length);
            const ref = await repository.rollback('g', target);
            await repository.waitForPacking('g');
            const data = await open().checkout('g', ref.version, { strict: true });
            expect(data).toEqual(plain.versions[target].data);
            // The rollback decides the order of what it brings back; take it as recorded.
            plain.data = copy(data);
            plain.tree = copy(await open().getTree('g', ref.treeHash));
            expect(sha(plain.tree)).toBe(ref.treeHash);
            plain.versions.push({ data: copy(data), treeHash: ref.treeHash });
          } else if (next() < 0.5) await repository.gc('g');
          else repository = open(12);
        }
        expect(await readAll()).toEqual(new Map());
        await repository.gc('g');
        expect(await readAll()).toEqual(new Map());
      },
      60_000
    );
  });

  describe('what an edit costs', () => {
    it('stores 500 edits in a small part of what whole trees took, each readable from two files', async () => {
      const repository = open(100);
      await seed(repository, 400);
      const wholeSize = JSON.stringify(plain.tree).length;
      for (let i = 0; i < 500; i++) await edit(repository, `edit ${i}`, `e${(i * 37) % 400}`);

      // A difference is always from a whole tree, and never more than 64 from one.
      const uses = new Map<string, number>();
      const whole = new Set<string>();
      for (const file of treeFiles()) {
        const stored = await decodeTreeFile(fs.readFileSync(objectFile(file)));
        if (!('base' in stored)) {
          whole.add(file.replace('.tree', ''));
          continue;
        }
        expect(stored.count).toBeLessThanOrEqual(64);
        expect('tree' in (await decodeTreeFile(fs.readFileSync(objectFile(`${stored.base}.tree`))))).toBe(true);
        uses.set(stored.base, (uses.get(stored.base) ?? 0) + 1);
      }
      expect(uses.size).toBeGreaterThan(1);
      expect(Math.max(...uses.values())).toBeLessThanOrEqual(64);
      // Packing takes a whole tree away with the last version that needs it.
      for (const { treeHash } of plain.versions.slice(-100)) whole.delete(treeHash);
      expect([...whole].filter((hash) => !uses.has(hash))).toEqual([]);

      const sizeOf = (folder: string) =>
        fs
          .readdirSync(path.join(graphDir, folder))
          .reduce((sum, file) => sum + fs.statSync(path.join(graphDir, folder, file)).size, 0);
      expect(sizeOf('objects') + sizeOf('packs') + sizeOf('versions')).toBeLessThan((wholeSize * 500) / 10);
      for (const version of [0, 1, 99, 100, 101, 250, 399, 400, 401, 463, 464, 465, 499, 500]) {
        const data = await open().checkout('g', version, { strict: true });
        expect(JSON.stringify(data)).toBe(JSON.stringify(plain.versions[version].data));
      }
    }, 60_000);

    it('stores a small tree whole, in the file and format it always had', async () => {
      const repository = open();
      await seed(repository, 5);
      await edit(repository, 'edited');
      expect(treeFiles()).toEqual([]);
      for (const { treeHash } of plain.versions) {
        expect(sha(JSON.parse(fs.readFileSync(objectFile(`${treeHash}.json`), 'utf-8')))).toBe(treeHash);
      }
    });

    it('gives an older release nothing it could take for a tree or an empty pack', async () => {
      const repository = open(5);
      await seed(repository);
      for (let i = 0; i < 12; i++) await edit(repository, `edit ${i}`);
      // It reads trees from <hash>.json only, and stops at a pack without objects.
      for (const { treeHash } of plain.versions) expect(fs.existsSync(objectFile(`${treeHash}.json`))).toBe(false);
      for (const file of fs.readdirSync(path.join(graphDir, 'packs'))) {
        const pack = JSON.parse(fs.readFileSync(path.join(graphDir, 'packs', file), 'utf-8')) as object;
        expect(Object.keys(pack)).toEqual(['format', 'id', 'createdAt', 'versionRange', 'versions', 'packed']);
      }
    });
  });

  describe('a crash', () => {
    /** The file system calls that change something. */
    const WRITES = ['writeFile', 'rename', 'unlink', 'mkdir'] as const;

    /**
     * Run `work` as a process that dies at its `at`-th change to the disk: that
     * one and all after it fail (a write leaves half its temporary file).
     * Whether it got that far.
     */
    const dyingAt = async (at: number, work: () => Promise<unknown>): Promise<boolean> => {
      let made = 0;
      for (const name of WRITES) {
        const real = fs.promises[name] as (...args: unknown[]) => Promise<unknown>;
        vi.spyOn(fs.promises, name).mockImplementation((async (...args: unknown[]) => {
          if (++made < at) return real(...args);
          if (made === at && name === 'writeFile') {
            const data = args[1] as string | Uint8Array;
            await real(args[0], data.slice(0, Math.floor(data.length / 2)));
          }
          throw new Error('the process is gone');
        }) as never);
      }
      const died = await work().then(
        () => made >= at,
        () => true
      );
      vi.restoreAllMocks();
      return died;
    };

    it.each([
      ['a difference', 5],
      ['a whole tree', 64],
    ])(
      'at any step of a commit that stores %s leaves the old head or the new one',
      async (_name, before) => {
        const setUp = open();
        await seed(setUp);
        for (let i = 0; i < before; i++) await edit(setUp, `edit ${i}`);
        const saved = path.join(dir, 'saved');
        fs.cpSync(graphDir, saved, { recursive: true });
        const versions = plain.versions.length;

        let recorded = 0;
        for (let at = 1; ; at++) {
          fs.rmSync(graphDir, { recursive: true });
          fs.cpSync(saved, graphDir, { recursive: true });
          plain.versions.length = versions;
          plain.data = copy(plain.versions[versions - 1].data);
          plain.tree = copy(await open().getTree('g', plain.versions[versions - 1].treeHash));

          const change = changes({ modified: [event('e9', 'the edit that crashes')] });
          const died = await dyingAt(at, () => open().commit('g', change, 'update'));
          const head = await open().getLatestVersion('g');
          if (head?.version === versions) {
            plain.apply(change);
            recorded++;
          } else expect(head?.version).toBe(versions - 1);
          // Life goes on from whichever it was, over whatever the crash left.
          await edit(open(), 'after the crash');
          expect(await readAll({ whole: versions - 1 })).toEqual(new Map());
          if (!died) break;
          expect(at).toBeLessThan(50);
        }
        // The last steps come after the version is recorded.
        expect(recorded).toBeGreaterThan(1);
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_600_000);
        await open().gc('g');
        expect(fs.readdirSync(path.join(graphDir, 'objects')).filter((file) => file.endsWith('.tmp'))).toEqual([]);
        expect(await readAll()).toEqual(new Map());
      },
      60_000
    );

    it('at any step of packing loses no version', async () => {
      const setUp = open();
      await seed(setUp, 60);
      for (let i = 0; i < 12; i++) await edit(setUp, `edit ${i}`, `e${i}`);
      const saved = path.join(dir, 'saved');
      fs.cpSync(graphDir, saved, { recursive: true });
      let at = 1;
      for (; ; at++) {
        fs.rmSync(graphDir, { recursive: true });
        fs.cpSync(saved, graphDir, { recursive: true });
        const died = await dyingAt(at, () => open().packVersions('g', 0, 7));
        expect(await readAll({ whole: Infinity })).toEqual(new Map());
        expect((await open().getVersionHistory('g', 100)).total).toBe(13);
        await open().gc('g');
        expect(await readAll()).toEqual(new Map());
        // A failed unlink is passed over, so packing itself ends well past the write.
        if (!died) break;
        expect(at).toBeLessThan(200);
      }
      expect(at).toBeGreaterThan(10);
    }, 60_000);

    it('or a disk that does not give back what was written: the pack is discarded, and no loose file removed', async () => {
      const repository = open();
      await seed(repository);
      for (let i = 0; i < 6; i++) await edit(repository, `edit ${i}`);
      const before = fs.readdirSync(path.join(graphDir, 'objects')).sort();
      const real = fs.promises.writeFile as (...args: unknown[]) => Promise<unknown>;
      vi.spyOn(fs.promises, 'writeFile').mockImplementation((async (file: string, data: string, ...rest: unknown[]) =>
        real(
          file,
          file.includes(`${path.sep}packs${path.sep}`) ? data.replace(/"packed":"(.{300})./, '"packed":"$1A') : data,
          ...rest
        )) as never);
      await expect(repository.packVersions('g', 0, 4)).rejects.toThrow(/did not read back/);
      vi.restoreAllMocks();
      expect(fs.readdirSync(path.join(graphDir, 'packs'))).toEqual([]);
      expect(fs.readdirSync(path.join(graphDir, 'objects')).sort()).toEqual(before);
      expect(fs.readdirSync(path.join(graphDir, 'versions'))).toHaveLength(7);
      expect(await readAll()).toEqual(new Map());
    });
  });

  describe('a damaged or missing file', () => {
    const spoil: Array<[string, (file: string) => void]> = [
      ['missing', (file) => fs.unlinkSync(file)],
      ['cut short', (file) => fs.truncateSync(file, Math.floor(fs.statSync(file).size / 2))],
      ['empty', (file) => fs.truncateSync(file, 0)],
      [
        'changed in one byte',
        (file) => {
          const data = fs.readFileSync(file);
          data[Math.floor(data.length / 2)] ^= 0x20;
          fs.writeFileSync(file, data);
        },
      ],
      ['another tree', (file) => fs.copyFileSync(objectFile(`${plain.versions[70].treeHash}.tree`), file)],
    ];

    /** 71 versions: 0 stored whole, 1 to 64 as differences from it, 65 whole, 66 to 70 from that. */
    const history = async () => {
      const repository = open();
      await seed(repository);
      for (let i = 1; i <= 70; i++) await edit(repository, `edit ${i}`, `e${i % 7}`);
    };
    const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

    it.each(spoil)(
      '%s: loses only the versions that need it, and says which file',
      async (_name, damage) => {
        await history();
        const cases: Array<[at: number, lost: number[]]> = [
          [0, range(0, 64)],
          [1, [1]],
          [40, [40]],
          [64, [64]],
          [65, range(65, 70)],
          [69, [69]],
        ];
        for (const [at, lost] of cases) {
          const { treeHash } = plain.versions[at];
          const file = objectFile(`${treeHash}.tree`);
          const whole = fs.readFileSync(file);
          damage(file);
          const failed = await readAll({ whole: Infinity });
          expect([...failed.keys()]).toEqual(lost);
          for (const message of failed.values()) {
            expect(message).toContain('Tree not found');
            expect(message).toContain(treeHash);
          }
          fs.writeFileSync(file, whole);
        }
        expect(await readAll()).toEqual(new Map());
      },
      60_000
    );

    it('refuses to build on a head it cannot read, and builds whole on one it still can', async () => {
      await history();
      const repository = open();
      const base = objectFile(`${plain.versions[65].treeHash}.tree`);
      const saved = fs.readFileSync(base);
      await repository.getHeadTree('g');
      fs.unlinkSync(base);
      await expect(open().commit('g', changes({ deleted: [{ type: 'event', id: 'e1' }] }), 'delete')).rejects.toThrow(
        /difference from another tree that cannot be read/
      );
      // This one has the head in memory: what it writes does not lean on the lost file.
      await edit(repository, 'after the loss');
      expect([...(await readAll()).keys()]).toEqual(range(65, 70));
      fs.writeFileSync(base, saved);
      expect(await readAll()).toEqual(new Map());
    });

    it('writes a damaged tree again when a version has the same content', async () => {
      await history();
      const { treeHash } = plain.versions[0];
      fs.writeFileSync(objectFile(`${treeHash}.tree`), 'damaged');
      const repository = open();
      // Undo every edit in one commit: the tree of version 0 again.
      await commit(repository, { modified: range(0, 6).map((i) => event(`e${i}`, 'as written')) });
      expect(plain.versions[71].treeHash).toBe(treeHash);
      expect(await readAll()).toEqual(new Map());
    });

    it('collects nothing while it cannot tell what a tree needs', async () => {
      await history();
      const file = objectFile(`${plain.versions[40].treeHash}.tree`);
      fs.writeFileSync(file, 'damaged');
      const before = fs.readdirSync(path.join(graphDir, 'objects')).length;
      await expect(open().gc('g')).rejects.toThrow(`${plain.versions[40].treeHash}.tree cannot be read`);
      expect(fs.readdirSync(path.join(graphDir, 'objects'))).toHaveLength(before);
      fs.unlinkSync(file);
      await open().gc('g');
      expect([...(await readAll()).keys()]).toEqual([40]);
    });

    it('packs the versions around a lost tree, and removes nothing it did not pack', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await history();
      const file = objectFile(`${plain.versions[0].treeHash}.tree`);
      const saved = fs.readFileSync(file);
      fs.writeFileSync(file, 'damaged');
      await open().packVersions('g', 0, 66);
      expect([...(await readAll()).keys()]).toEqual(range(0, 64));
      // Put back from a backup, it brings them all back.
      fs.writeFileSync(file, saved);
      expect(await readAll()).toEqual(new Map());
    });

    it('in a pack: loses the versions of that pack, says so, and restores nothing from it', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const repository = open(10);
      await seed(repository);
      for (let i = 1; i <= 45; i++) await edit(repository, `edit ${i}`, `e${i % 7}`);
      const packs = fs.readdirSync(path.join(graphDir, 'packs'));
      const pack = packs.find((file) => file.startsWith('pack_v11-20_'))!;
      const file = path.join(graphDir, 'packs', pack);
      const text = fs.readFileSync(file, 'utf-8');

      // The versions can be listed, their trees not opened.
      const at = text.indexOf('"packed":"') + 400;
      fs.writeFileSync(file, `${text.slice(0, at)}${text[at] === 'A' ? 'B' : 'A'}${text.slice(at + 1)}`);
      expect((await open().getVersionHistory('g', 100)).versions).toHaveLength(46);
      let failed = await readAll();
      expect([...failed.keys()]).toEqual(range(11, 20));
      expect(failed.get(15)).toContain('Tree not found');
      expect(errors.mock.calls.some(([message]) => String(message).includes(pack))).toBe(true);
      await expect(open().gc('g')).rejects.toThrow(pack);

      // Not a pack at all.
      fs.writeFileSync(file, text.slice(0, 500));
      failed = await readAll();
      expect([...failed.keys()]).toEqual(range(11, 20));
      expect(failed.get(15)).toContain(pack);
      await expect(open().rollback('g', 15)).rejects.toThrow(pack);

      fs.writeFileSync(file, text);
      expect(await readAll()).toEqual(new Map());
    });

    it('refuses a rollback that would delete a record it cannot read', async () => {
      const repository = open();
      await seed(repository);
      await edit(repository, 'edited');
      await commit(repository, { deleted: [{ type: 'event', id: 'e3' }] });
      fs.unlinkSync(objectFile(`${sha({ type: 'event', data: event('e3', 'edited').data })}.json`));
      await expect(open().rollback('g', 1)).rejects.toThrow(/event e3/);
      expect((await open().getLatestVersion('g'))?.version).toBe(2);
      // One that is lost but is the same in both is no reason to refuse.
      fs.unlinkSync(objectFile(`${sha({ type: 'event', data: event('e7', 'as written').data })}.json`));
      expect((await open().rollback('g', 0)).version).toBe(3);
      expect(await open().getHeadIds('g', 'event')).toHaveLength(100);
    });

    it('keeps an older pack a wider one covers, unless the wider one holds all of it', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const repository = open();
      await seed(repository);
      for (let i = 1; i <= 12; i++) await edit(repository, `edit ${i}`, `e${i}`);
      await repository.packVersions('g', 0, 3);
      const narrow = fs.readdirSync(path.join(graphDir, 'packs'))[0];
      const wide = 'pack_v0-5_1700000000000_old.json';
      fs.writeFileSync(path.join(graphDir, 'packs', wide), '{"damaged');
      await repository.packVersions('g', 6, 8);
      expect(fs.readdirSync(path.join(graphDir, 'packs'))).toContain(narrow);
      fs.unlinkSync(path.join(graphDir, 'packs', wide));
      expect(await readAll()).toEqual(new Map());
    });
  });
});
