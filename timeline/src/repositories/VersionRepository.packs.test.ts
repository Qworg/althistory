import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as v8 from 'v8';
import * as vm from 'vm';
import { openPack, readPackEnvelope, treeOfPack } from './treeStorage';
import type { UnreadableRecord } from '../models/Graph';
import { VersionRepository } from './VersionRepository';

/**
 * Objects looked up in pack files, on a real directory. An object lost for
 * good is in no pack, and the metadata summary retries it on every commit
 * (#46): once the packs are indexed, that miss must not read and parse every
 * pack again.
 */
describe('VersionRepository pack lookups', () => {
  let dir: string;
  let repository: VersionRepository;

  beforeEach(async () => {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'version-packs-'));
    // Packs every fifth version, from version 0, as the store does every hundredth.
    repository = new VersionRepository({ dataDir: dir, packThreshold: 5 });
    await repository.initializeGraph('g1');
    for (let i = 0; i < 16; i++) {
      await repository.commit(
        'g1',
        { added: [{ type: 'event', id: `e${i}`, data: { description: `Event ${i}` } }], modified: [], deleted: [] },
        'create',
        `Added e${i}`
      );
      // Packing runs in the background; each pack is in place before the next commit.
      await repository.waitForPacking('g1');
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.promises.rm(dir, { recursive: true, force: true });
  });

  const packReads = (spy: { mock: { calls: ReadonlyArray<ReadonlyArray<unknown>> } }) =>
    spy.mock.calls.filter(([file]) => String(file).includes(`${path.sep}packs${path.sep}`)).length;

  it('reads no pack again for a hash that is in none of them', async () => {
    const packs = await fs.promises.readdir(path.join(dir, 'graphs', 'g1', 'packs'));
    expect(packs.length).toBeGreaterThan(1);
    const missing = 'f'.repeat(64);

    const readFile = vi.spyOn(fs.promises, 'readFile');
    expect(await repository.getObject('g1', missing)).toBeNull();
    expect(packReads(readFile)).toBe(packs.length);

    readFile.mockClear();
    expect(await repository.getObject('g1', missing)).toBeNull();
    expect(await repository.getObject('g1', missing)).toBeNull();
    expect(packReads(readFile)).toBe(0);
  });

  it('still finds a packed object whose loose file is gone, reading only the pack that holds it', async () => {
    const head = await repository.getHeadTree('g1');
    const hash = head!.tree.events.e0!;
    // Prime the index, then lose the loose copy: only a pack holds it now.
    await repository.getObject('g1', 'f'.repeat(64));
    await fs.promises.unlink(path.join(dir, 'graphs', 'g1', 'objects', `${hash}.json`));

    const readFile = vi.spyOn(fs.promises, 'readFile');
    expect((await repository.getObject('g1', hash))?.data).toMatchObject({ description: 'Event 0' });
    expect(packReads(readFile)).toBe(1);

    // The packs after the one that held it stay indexed: a miss still reads none.
    readFile.mockClear();
    expect(await repository.getObject('g1', 'f'.repeat(64))).toBeNull();
    expect(packReads(readFile)).toBe(0);
  });

  it('reads each pack once for a whole version that only packs hold (#171)', async () => {
    const objects = path.join(dir, 'graphs', 'g1', 'objects');
    const { tree } = (await repository.getHeadTree('g1'))!;
    for (const hash of Object.values(tree.events)) await fs.promises.unlink(path.join(objects, `${hash}.json`));
    const packs = await fs.promises.readdir(path.join(dir, 'graphs', 'g1', 'packs'));

    const readFile = vi.spyOn(fs.promises, 'readFile');
    // The newest version is in no pack, so neither is its own event.
    const unreadable: UnreadableRecord[] = [];
    const whole = await repository.resolveTree('g1', tree, { unreadable });
    expect(packReads(readFile)).toBeLessThanOrEqual(packs.length);
    expect(Object.keys(whole.events).length + unreadable.length).toBe(16);
    expect(Object.keys(whole.events).length).toBeGreaterThanOrEqual(10);
    // In the order the tree names them, as they were read one by one.
    expect(Object.keys(whole.events)).toEqual(Object.keys(tree.events).filter((id) => id in whole.events));
  });

  it('reads a long history without opening the trees of any pack', async () => {
    const parse = vi.spyOn(JSON, 'parse');
    const history = await repository.getVersionHistory('g1', Number.MAX_SAFE_INTEGER, 0);
    expect(history.versions).toHaveLength(16);
    expect(parse.mock.results.some(({ value }) => value && typeof value === 'object' && 'trees' in value)).toBe(false);
  });

  it('reads a long history of older packs holding one at a time, and keeps none of their trees', async () => {
    const packsDir = path.join(dir, 'graphs', 'g1', 'packs');
    const packs = await fs.promises.readdir(packsDir);
    expect(packs.length).toBeGreaterThan(2);
    // As a release from before packs were compressed wrote them.
    for (const file of packs) {
      const envelope = readPackEnvelope(await fs.promises.readFile(path.join(packsDir, file), 'utf-8'));
      const content = await openPack(envelope);
      const { versionRange, versions } = envelope;
      const trees = Object.fromEntries(Object.keys(content.trees).map((hash) => [hash, treeOfPack(content, hash)]));
      const old = { id: file, createdAt: '', versionRange, objects: content.objects, trees, versions };
      await fs.promises.writeFile(path.join(packsDir, file), JSON.stringify(old));
    }
    v8.setFlagsFromString('--expose_gc');
    const collect = vm.runInNewContext('gc') as () => void;

    // The trees of every pack parsed, as they can still be reached when the next one is.
    // (`WeakRef` is newer than the `lib` this package compiles with.)
    interface Weak {
      deref(): object | undefined;
    }
    const { WeakRef } = globalThis as unknown as { WeakRef: new (target: object) => Weak };
    const trees: Weak[] = [];
    const alive: number[] = [];
    const parse = JSON.parse;
    const count = (): void => {
      collect();
      alive.push(trees.filter((tree) => tree.deref() !== undefined).length);
    };
    JSON.parse = (...args: Parameters<typeof parse>) => {
      const parsed = parse(...args) as { trees?: object } | null;
      if (parsed?.trees) {
        count();
        trees.push(new WeakRef(parsed.trees));
      }
      return parsed;
    };
    let history: Awaited<ReturnType<typeof repository.getVersionHistory>>;
    try {
      history = await repository.getVersionHistory('g1', Number.MAX_SAFE_INTEGER, 0);
      await new Promise((resolve) => setImmediate(resolve));
      count();
    } finally {
      JSON.parse = parse;
    }

    expect(history.versions.map(({ version }) => version)).toEqual(Array.from({ length: 16 }, (_, i) => 15 - i));
    expect(trees).toHaveLength(packs.length);
    expect(Math.max(...alive.slice(0, -1))).toBeLessThanOrEqual(1);
    expect(alive[alive.length - 1]).toBe(0);
  });

  it('reads a pack written after the index was made', async () => {
    const late = { type: 'event', data: { id: 'late' } };
    const missing = crypto.createHash('sha256').update(JSON.stringify(late)).digest('hex');
    await repository.getObject('g1', missing);
    const pack = {
      id: 'late',
      createdAt: new Date().toISOString(),
      versionRange: { start: 0, end: 0 },
      objects: { [missing]: late },
      trees: {},
      versions: [],
    };
    await fs.promises.writeFile(path.join(dir, 'graphs', 'g1', 'packs', 'late.json'), JSON.stringify(pack));
    expect((await repository.getObject('g1', missing))?.data).toMatchObject({ id: 'late' });
  });
});
