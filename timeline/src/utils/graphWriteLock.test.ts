import { describe, it, expect } from 'vitest';
import { withGraphWrite } from './graphWriteLock';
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
});
