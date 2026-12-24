import { describe, expect, it, vi } from 'vitest';
import { RequestBudget, RequestCancelledError, runWithBudget } from './requestBudget';
import { TaskSlots } from './taskSlots';

const pause = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

describe('TaskSlots', () => {
  it('gives the places on in order, and frees one whose task failed', async () => {
    const slots = new TaskSlots(1);
    const order: number[] = [];
    const failing = slots.run(async () => {
      await pause(5);
      throw new Error('no');
    });
    const rest = [1, 2, 3].map((n) => slots.run(async () => void order.push(n)));
    await expect(failing).rejects.toThrow('no');
    await Promise.all(rest);
    expect(order).toEqual([1, 2, 3]);
    await expect(slots.run(async () => 'free')).resolves.toBe('free');
  });

  it('keeps a place for others beside a caller who asks for many, and lets nobody run twice over', async () => {
    const slots = new TaskSlots(3, 2);
    const order: string[] = [];
    let running = 0;
    let most = 0;
    const ask = (caller: string, name: string) =>
      slots.run(async () => {
        order.push(name);
        most = Math.max(most, ++running);
        await pause(5);
        running--;
      }, caller);
    await Promise.all([...[1, 2, 3, 4, 5].map((n) => ask('many', `many ${n}`)), ask('one', 'one')]);
    expect(order.slice(0, 3)).toEqual(['many 1', 'many 2', 'one']);
    expect(order).toHaveLength(6);
    expect(most).toBe(3);
  });

  it('lets a request that has saved something wait on, though its client left', async () => {
    const slots = new TaskSlots(1);
    const first = slots.run(() => pause(10));
    const budget = new RequestBudget(60_000, () => undefined);
    budget.markCommitted();
    const waiting = runWithBudget(budget, () => slots.run(async () => 'finished'));
    budget.abandon();
    await first;
    await expect(waiting).resolves.toBe('finished');
  });

  it.each(['answered 408', 'left by its client'])(
    'answers a request that was %s while it waited at once, and does not start its work',
    async (how) => {
      const slots = new TaskSlots(1);
      let end!: () => void;
      const first = slots.run(() => new Promise<void>((resolve) => (end = resolve)));
      const budget = new RequestBudget(60_000, () => undefined);
      const task = vi.fn(async () => undefined);
      const waiting = runWithBudget(budget, () => slots.run(task));
      if (how === 'answered 408') budget.expireNow();
      else budget.abandon();
      await expect(waiting).rejects.toBeInstanceOf(RequestCancelledError);
      end();
      await first;
      expect(task).not.toHaveBeenCalled();
      await expect(slots.run(async () => 'free')).resolves.toBe('free');
    }
  );
});
