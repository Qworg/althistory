import { checkpoint, currentBudget } from './requestBudget';

/**
 * Lets a few heavy reads run at once; the rest wait in the order they came. A
 * request that is answered (a 408) or whose client leaves while it waits does
 * not take its turn.
 */
export class TaskSlots {
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly atOnce: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.running < this.atOnce) this.running++;
    // The one that ends hands its place on.
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      checkpoint();
      currentBudget()?.abandoned.throwIfAborted();
      return await task();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }
}
