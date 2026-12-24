/**
 * A graph index that is there but cannot be read (#161): it was read as "no
 * graphs" while every graph was on disk.
 */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GraphRepository } from './GraphRepository';

describe('GraphRepository with a damaged index', () => {
  let dataDir: string;
  let repository: GraphRepository;
  const indexPath = () => path.join(dataDir, 'graphs', 'index.json');
  const graphDirs = async () =>
    (await fs.readdir(path.join(dataDir, 'graphs'), { withFileTypes: true })).filter((e) => e.isDirectory()).length;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'damaged-index-'));
    repository = new GraphRepository({ dataDir });
    await repository.initialize();
  });
  afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  it.each(['{"graphs": ["a', '[]', 'null', '{"graphs": 3}'])(
    'refuses to list, name an active graph or create while it reads %s',
    async (damage) => {
      const graph = await repository.create({ name: 'First' });
      await fs.writeFile(indexPath(), damage);

      expect(await repository.indexIsReadable()).toBe(false);
      await expect(repository.findAll()).rejects.toThrow(/graph index .*index\.json cannot be read/);
      await expect(repository.getActiveGraph()).rejects.toThrow(/cannot be read/);
      await expect(repository.exists(graph.id)).rejects.toThrow(/cannot be read/);
      const before = await graphDirs();
      await expect(repository.create({ name: 'Second' })).rejects.toThrow(/cannot be read/);
      // Nothing half made is left behind, and the damaged file is as it was.
      expect(await graphDirs()).toBe(before);
      expect(await fs.readFile(indexPath(), 'utf8')).toBe(damage);
    }
  );

  /** Everything under the data directory, by path, with what each file holds. */
  const onDisk = async () => {
    const names = (await fs.readdir(dataDir, { recursive: true, withFileTypes: true })) as unknown as Array<{
      name: string;
      parentPath: string;
      isFile(): boolean;
    }>;
    const files = names.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
    return Object.fromEntries(
      await Promise.all(files.sort().map(async (file) => [file, await fs.readFile(file, 'utf8')] as const))
    );
  };

  it.each([
    ['branch', (id: string) => repository.branch(id, 'Refused branch')],
    ['activate', (id: string) => repository.activate(id)],
    ['delete', (id: string) => repository.delete(id)],
    ['remove for good', (id: string) => repository.hardDelete(id)],
  ])('refuses to %s before it writes anything, so the next start finds the graphs as they were', async (_what, act) => {
    const first = await repository.create({ name: 'First' });
    await repository.commitChanges(
      first.id,
      { added: [{ type: 'event', id: 'e1', data: { id: 'e1', description: 'x' } }], modified: [], deleted: [] },
      'create'
    );
    await fs.writeFile(indexPath(), '{"graphs": ["');
    const before = await onDisk();

    await expect(act(first.id)).rejects.toThrow(/cannot be read/);
    expect(await onDisk()).toEqual(before);

    const restarted = new GraphRepository({ dataDir });
    await restarted.initialize();
    expect((await restarted.findAll()).graphs.map((graph) => graph.name)).toEqual(['First']);
    expect(await restarted.getActiveGraph()).toMatchObject({ id: first.id, status: 'active' });
  });

  it('is rebuilt when it is missing beside its graphs, and is not started afresh by a create', async () => {
    const first = await repository.create({ name: 'First' });
    await fs.rm(indexPath());

    expect(await repository.indexIsReadable()).toBe(false);
    await expect(repository.findAll()).rejects.toThrow(/the file is missing/);
    await expect(repository.create({ name: 'Second' })).rejects.toThrow(/the file is missing/);

    const restarted = new GraphRepository({ dataDir });
    await restarted.initialize();
    expect((await restarted.findAll()).graphs.map((graph) => graph.id)).toEqual([first.id]);
    expect((await restarted.getActiveGraph())?.id).toBe(first.id);
    expect((await fs.readdir(path.join(dataDir, 'graphs'))).filter((name) => name.includes('.damaged-'))).toEqual([]);
  });

  it('is rebuilt from the graphs on disk at the next start, the damaged file kept', async () => {
    const first = await repository.create({ name: 'First' });
    const second = await repository.create({ name: 'Second' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await repository.update(second.id, { description: 'changed last' });
    await fs.mkdir(path.join(dataDir, 'graphs', 'not-a-graph'));
    await fs.writeFile(indexPath(), '{"graphs": ["');

    const restarted = new GraphRepository({ dataDir });
    await restarted.initialize();

    expect((await restarted.findAll()).graphs.map((graph) => graph.id).sort()).toEqual([first.id, second.id].sort());
    expect((await restarted.getActiveGraph())?.id).toBe(second.id);
    const kept = (await fs.readdir(path.join(dataDir, 'graphs'))).filter((name) => name.includes('.damaged-'));
    expect(kept).toHaveLength(1);
    expect(await fs.readFile(path.join(dataDir, 'graphs', kept[0]!), 'utf8')).toBe('{"graphs": ["');
  });

  it('still reads a missing index as no graphs yet', async () => {
    await fs.rm(indexPath());
    expect(await repository.indexIsReadable()).toBe(true);
    expect((await repository.findAll()).total).toBe(0);
  });

  it('makes the index, and its folder, with the first graph when nothing has been set up', async () => {
    const fresh = new GraphRepository({ dataDir: path.join(dataDir, 'fresh') });
    const first = await fresh.create({ name: 'First' });
    expect((await fresh.findAll()).graphs.map((graph) => graph.id)).toEqual([first.id]);
  });
});
