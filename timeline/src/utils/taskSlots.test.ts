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

  it.each(['answered 408', 'left by its client'])(
    'does not start the work of a request that was %s while it waited',
    async (how) => {
      const slots = new TaskSlots(1);
      const first = slots.run(() => pause(10));
      const budget = new RequestBudget(60_000, () => undefined);
      const task = vi.fn(async () => undefined);
      const waiting = runWithBudget(budget, () => slots.run(task));
      if (how === 'answered 408') budget.expireNow();
      else budget.abandon();
      await first;
      await expect(waiting).rejects.toBeInstanceOf(RequestCancelledError);
      expect(task).not.toHaveBeenCalled();
      await expect(slots.run(async () => 'free')).resolves.toBe('free');
    }
  );
});
