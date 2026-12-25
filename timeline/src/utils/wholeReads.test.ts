import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { VersionRepository } from '@/repositories/VersionRepository';
import { withWholeReadSlot } from './wholeReads';

describe('withWholeReadSlot', () => {
  it('lets four large reads run at once, the others in turn, and small ones past them', async () => {
    let running = 0;
    let most = 0;
    const order: number[] = [];
    const open: Array<() => void> = [];
    const reads = Array.from({ length: 7 }, (_, index) =>
      withWholeReadSlot(5000, async () => {
        order.push(index);
        most = Math.max(most, (running += 1));
        await new Promise<void>((resolve) => open.push(resolve));
        running -= 1;
        return index;
      })
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual([0, 1, 2, 3]);
    expect(await withWholeReadSlot(3, async () => 'small')).toBe('small');
    while (open.length > 0) {
      open.shift()!();
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(await Promise.all(reads)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(order).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(most).toBe(4);
  });

  it('counts every read of many records from the version store, of a head and of a version', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'whole-reads-'));
    try {
      const repository = new VersionRepository({ dataDir });
      const graphs = ['a', 'b', 'c', 'd', 'e', 'f'];
      for (const graph of graphs) {
        await repository.initializeGraph(graph);
        const added = Array.from({ length: 200 }, (_, n) => ({
          type: 'event' as const,
          id: `e${n}`,
          data: { graph, n },
        }));
        await repository.commit(graph, { added, modified: [], deleted: [] }, 'import');
      }
      const inner = repository as unknown as { readObjects(...args: unknown[]): Promise<unknown> };
      const readObjects = inner.readObjects.bind(repository);
      let running = 0;
      let most = 0;
      vi.spyOn(inner, 'readObjects').mockImplementation(async (...args) => {
        most = Math.max(most, (running += 1));
        await new Promise((resolve) => setTimeout(resolve, 5));
        return readObjects(...args).finally(() => (running -= 1));
      });
      const heads = graphs.map((graph) => repository.readHead(graph));
      const versions = graphs.map((graph) => repository.checkout(graph, 0, { strict: true }));
      for (const head of await Promise.all(heads)) expect(Object.keys(head!.data.events)).toHaveLength(200);
      for (const version of await Promise.all(versions)) expect(Object.keys(version.events)).toHaveLength(200);
      expect(most).toBe(4);
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it('gives its place back when a read fails', async () => {
    for (let i = 0; i < 6; i++) {
      await expect(withWholeReadSlot(5000, () => Promise.reject(new Error('lost')))).rejects.toThrow('lost');
    }
    expect(await withWholeReadSlot(5000, async () => 'read')).toBe('read');
  });
});
