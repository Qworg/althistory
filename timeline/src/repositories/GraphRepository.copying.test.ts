import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GraphRepository } from './GraphRepository';

/** A graph a copy is still filling (`copying`, #47) is never listed by default nor made the active graph. */
describe('GraphRepository and a copy still filling', () => {
  let dir: string;
  let repository: GraphRepository;

  beforeEach(async () => {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'graph-copying-'));
    repository = new GraphRepository({ dataDir: dir });
    await repository.initialize();
  });

  afterEach(async () => {
    await fs.promises.rm(dir, { recursive: true, force: true });
  });

  it('is not made active when it is the first graph', async () => {
    const copy = await repository.create({ name: 'Filling', status: 'copying' });
    expect(await repository.getActiveGraph()).toBeNull();
    expect((await repository.findAll()).graphs).toEqual([]);
    expect((await repository.findAll({ status: 'copying' })).graphs.map((g) => g.id)).toEqual([copy.id]);
  });

  it.each(['delete', 'hardDelete'] as const)('is passed over when the active graph goes (%s)', async (how) => {
    const source = await repository.create({ name: 'Source' });
    const copy = await repository.create({ name: 'Filling', status: 'copying' });
    const archived = await repository.create({ name: 'Archived' });
    await repository.update(archived.id, { status: 'archived' });
    const other = await repository.create({ name: 'Other' });
    expect((await repository.getActiveGraph())?.id).toBe(source.id);

    await repository[how](source.id);
    expect((await repository.getActiveGraph())?.id).toBe(other.id);
    await repository[how](other.id);
    expect(await repository.getActiveGraph()).toBeNull();
    expect((await repository.findById(copy.id))?.status).toBe('copying');
  });
});
