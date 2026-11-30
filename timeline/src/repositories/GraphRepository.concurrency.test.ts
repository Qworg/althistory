import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { GraphRepository } from './GraphRepository';
import { DataCorruptionError } from '@/utils/errors';

/**
 * Graph metadata on a real disk (#45). A graph's `graph.json` used to be
 * overwritten in place, so a read that landed mid-write saw a truncated file,
 * failed to parse it, and reported the graph as missing (404).
 */
describe('GraphRepository metadata on disk', () => {
  let dataDir: string;
  let repository: GraphRepository;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'graph-metadata-'));
    repository = new GraphRepository({ dataDir });
    await repository.initialize();
  });

  afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  const metadataPath = (graphId: string) => path.join(dataDir, 'graphs', graphId, 'graph.json');

  it('never reports a graph missing while its metadata is being rewritten', async () => {
    const graph = await repository.create({ name: 'Busy graph' });
    // A large file widens the window a reader can land in.
    const actors = Array.from({ length: 20_000 }, (_, i) => `actor-${i.toString().padStart(6, '0')}`);
    const metadata = { eventCount: 1, arcCount: 0, relationshipCount: 0, pressureCount: 0, actors };

    let writing = true;
    let missing = 0;
    let reads = 0;
    const writer = (async () => {
      try {
        for (let i = 0; i < 40; i++) {
          const updated = await repository.update(graph.id, { name: `Busy graph ${i}`, metadata });
          if (!updated) missing++;
        }
      } finally {
        writing = false;
      }
    })();
    const reader = async () => {
      while (writing) {
        reads++;
        if ((await repository.findById(graph.id)) === null) missing++;
      }
    };

    await Promise.all([writer, reader(), reader(), reader(), reader()]);
    expect(reads).toBeGreaterThan(40);
    expect(missing).toBe(0);
  });

  it('leaves no temporary files beside the metadata', async () => {
    const graph = await repository.create({ name: 'Tidy graph' });
    await Promise.all(Array.from({ length: 10 }, (_, i) => repository.update(graph.id, { name: `Tidy ${i}` })));

    const files = await fs.readdir(path.dirname(metadataPath(graph.id)));
    expect(files.filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('answers null for a graph that does not exist', async () => {
    await expect(repository.findById('no-such-graph')).resolves.toBeNull();
  });

  it('raises, rather than answering null, for metadata that cannot be read', async () => {
    const graph = await repository.create({ name: 'Damaged graph' });
    await fs.writeFile(metadataPath(graph.id), '{"id": "', 'utf-8');

    await expect(repository.findById(graph.id)).rejects.toBeInstanceOf(DataCorruptionError);
  });

  it('raises for metadata that parses but does not describe a graph', async () => {
    const graph = await repository.create({ name: 'Nameless graph' });
    await fs.writeFile(metadataPath(graph.id), JSON.stringify({ id: graph.id, name: '' }), 'utf-8');

    await expect(repository.findById(graph.id)).rejects.toBeInstanceOf(DataCorruptionError);
  });

  it('still lists the other graphs when one has damaged metadata', async () => {
    const damaged = await repository.create({ name: 'Damaged' });
    const healthy = await repository.create({ name: 'Healthy' });
    await fs.writeFile(metadataPath(damaged.id), 'not json', 'utf-8');

    const { graphs } = await repository.findAll();
    expect(graphs.map((g) => g.id)).toEqual([healthy.id]);
  });
});
