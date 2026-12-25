import { describe, expect, it } from 'vitest';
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

  it('gives its place back when a read fails', async () => {
    for (let i = 0; i < 6; i++) {
      await expect(withWholeReadSlot(5000, () => Promise.reject(new Error('lost')))).rejects.toThrow('lost');
    }
    expect(await withWholeReadSlot(5000, async () => 'read')).toBe('read');
  });
});
