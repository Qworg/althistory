import { checkpoint, currentBudget } from './requestBudget';

/**
 * Lets a few heavy reads run at once, and of one caller fewer, so that a
 * caller who asks for many does not keep the others out; the rest wait in the
 * order they came. A request that is answered (a 408) or whose client leaves
 * while it waits does not take its turn.
 */
export class TaskSlots {
  private running = 0;
  private readonly runningOf = new Map<string, number>();
  private readonly waiting: Array<{ caller: string | undefined; start: () => void }> = [];

  constructor(
    private readonly atOnce: number,
    private readonly atOncePerCaller = atOnce
  ) {}

  /** Without a `caller`, only the limit on all of them holds. */
  async run<T>(task: () => Promise<T>, caller?: string): Promise<T> {
    await new Promise<void>((start) => {
      this.waiting.push({ caller, start });
      this.startNext();
    });
    try {
      checkpoint();
      currentBudget()?.abandoned.throwIfAborted();
      return await task();
    } finally {
      this.count(caller, -1);
      this.startNext();
    }
  }

  private startNext(): void {
    if (this.running >= this.atOnce) return;
    const at = this.waiting.findIndex(
      ({ caller }) => caller === undefined || (this.runningOf.get(caller) ?? 0) < this.atOncePerCaller
    );
    if (at < 0) return;
    const [{ caller, start }] = this.waiting.splice(at, 1);
    this.count(caller, 1);
    start();
  }

  private count(caller: string | undefined, by: 1 | -1): void {
    this.running += by;
    if (caller === undefined) return;
    const now = (this.runningOf.get(caller) ?? 0) + by;
    if (now === 0) this.runningOf.delete(caller);
    else this.runningOf.set(caller, now);
  }
}
