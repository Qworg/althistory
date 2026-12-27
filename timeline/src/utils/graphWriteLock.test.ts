import { describe, it, expect } from 'vitest';
import { withGraphWrite } from './graphWriteLock';
import { GraphBusyError } from './errors';
import { RequestBudget, runWithBudget } from './requestBudget';

const pause = (ms = 5): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('withGraphWrite', () => {
  it('runs the writes to one graph one at a time, in order', async () => {
    const log: string[] = [];
    const write = (name: string, ms: number) => () =>
      withGraphWrite('g', async () => {
        log.push(`${name} start`);
        await pause(ms);
        log.push(`${name} end`);
      });
    await Promise.all([write('a', 15)(), write('b', 1)(), write('c', 1)()]);
    expect(log).toEqual(['a start', 'a end', 'b start', 'b end', 'c start', 'c end']);
  });

  it('does not make different graphs wait for each other', async () => {
    let release!: () => void;
    const first = withGraphWrite('one', () => new Promise<void>((resolve) => (release = resolve)));
    await expect(withGraphWrite('two', async () => 'done')).resolves.toBe('done');
    release();
    await first;
  });

  it('is re-entrant, also from under a turn on another graph', async () => {
    const value = await withGraphWrite('a', () =>
      withGraphWrite('b', () => withGraphWrite('a', async () => withGraphWrite('b', async () => 7)))
    );
    expect(value).toBe(7);
  });

  it('gives the turn on after a write that failed', async () => {
    await expect(
      withGraphWrite('f', async () => {
        throw new Error('no');
      })
    ).rejects.toThrow('no');
    await expect(withGraphWrite('f', async () => 'next')).resolves.toBe('next');
  });

  it('makes work left running past its turn wait like any other', async () => {
    const log: string[] = [];
    let job!: Promise<void>;
    await withGraphWrite('j', async () => {
      job = (async () => {
        await pause(5);
        await withGraphWrite('j', async () => void log.push('job'));
      })();
    });
    const next = withGraphWrite('j', async () => {
      await pause(20);
      log.push('write');
    });
    await Promise.all([job, next]);
    expect(log).toEqual(['write', 'job']);
  });

  it('writes nothing for a request that ran out of time while it waited', async () => {
    let release!: () => void;
    const first = withGraphWrite('t', () => new Promise<void>((resolve) => (release = resolve)));
    const budget = new RequestBudget(60_000, () => undefined);
    let wrote = false;
    const waiting = runWithBudget(budget, () =>
      withGraphWrite('t', async () => {
        wrote = true;
      })
    );
    budget.expireNow();
    release();
    await first;
    await expect(waiting).rejects.toThrow(/ran out of time/);
    expect(wrote).toBe(false);
  });

  /** A write that holds the graph until it is let go. */
  function hold(graphId: string): { release: () => void; done: Promise<void> } {
    let release!: () => void;
    const done = withGraphWrite(graphId, () => new Promise<void>((resolve) => (release = resolve)));
    return { release: () => release(), done };
  }

  it('does not use up the budget of a request while it waits, and runs it on what was left', async () => {
    const { release, done } = hold('b');
    let expired = 0;
    const budget = new RequestBudget(60, () => void (expired += 1));
    budget.start();
    const wrote = runWithBudget(budget, () => withGraphWrite('b', async () => 'wrote'));
    await pause(150);
    expect(expired).toBe(0);
    release();
    await done;
    await expect(wrote).resolves.toBe('wrote');
    await pause(100);
    expect(expired).toBe(1);
    budget.dispose();
  });

  it('gives a wait up after its limit, and the write behind it still waits for the one before', async () => {
    const { release, done } = hold('w');
    const log: string[] = [];
    const busy = withGraphWrite('w', async () => void log.push('never'), { maxWaitMs: 20 });
    const next = withGraphWrite('w', async () => void log.push('next'));
    await expect(busy).rejects.toBeInstanceOf(GraphBusyError);
    await pause(20);
    expect(log).toEqual([]);
    release();
    await Promise.all([done, next]);
    expect(log).toEqual(['next']);
  });

  it('gives up the place of a request whose client is gone', async () => {
    const { release, done } = hold('c');
    const budget = new RequestBudget(60_000, () => undefined);
    budget.start();
    let wrote = false;
    const waiting = runWithBudget(budget, () => withGraphWrite('c', async () => void (wrote = true)));
    budget.abandon();
    await expect(waiting).rejects.toThrow(/went away/);
    release();
    await done;
    expect(wrote).toBe(false);
  });

  it('keeps the place of a request that has saved something, whatever becomes of its client', async () => {
    const { release, done } = hold('e');
    const budget = new RequestBudget(60_000, () => undefined);
    budget.start();
    budget.markCommitted();
    const waiting = runWithBudget(budget, () => withGraphWrite('e', async () => 'rest'));
    budget.abandon();
    release();
    await done;
    await expect(waiting).resolves.toBe('rest');
  });

  it('lets work of a request that has its answer wait as long as it takes', async () => {
    const { release, done } = hold('d');
    const budget = new RequestBudget(60_000, () => undefined);
    budget.start();
    budget.dispose();
    const job = runWithBudget(budget, () => withGraphWrite('d', async () => 'job'));
    await pause(20);
    release();
    await done;
    await expect(job).resolves.toBe('job');
  });
});

describe('extendTo', () => {
  it('gives a request a longer budget from its start, never a shorter one, nor one already spent', async () => {
    let expired = 0;
    const budget = new RequestBudget(40, () => void (expired += 1));
    budget.start();
    budget.extendTo(200);
    budget.extendTo(10);
    expect(budget.limitMs).toBe(200);
    await pause(100);
    expect(expired).toBe(0);
    await pause(160);
    expect(expired).toBe(1);
    expect(budget.signal.aborted).toBe(true);
    budget.extendTo(1000);
    expect(budget.limitMs).toBe(200);
    budget.dispose();
  });
});
