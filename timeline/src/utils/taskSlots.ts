import { currentBudget } from './requestBudget';

/**
 * Lets a few heavy reads run at once, and of one caller fewer, so that a
 * caller who asks for many does not keep the others out; the rest wait in the
 * order they came. A request that runs out of time or whose client leaves
 * while it waits gives its place in the queue up; one that has saved something
 * waits on, whatever becomes of its client.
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
    await this.takePlace(caller);
    try {
      return await task();
    } finally {
      this.count(caller, -1);
      this.startNext();
    }
  }

  private takePlace(caller: string | undefined): Promise<void> {
    const budget = currentBudget();
    return new Promise<void>((resolve, reject) => {
      const settle = (end: () => void): void => {
        budget?.signal.removeEventListener('abort', leave);
        budget?.abandoned.removeEventListener('abort', leave);
        end();
      };
      const place = { caller, start: () => settle(resolve) };
      const leave = (): void => {
        const late = budget!.signal.aborted;
        if (!late && budget!.isCommitted) return;
        const at = this.waiting.indexOf(place);
        if (at >= 0) this.waiting.splice(at, 1);
        settle(() => reject((late ? budget!.signal : budget!.abandoned).reason));
      };
      if (budget?.signal.aborted || (budget?.abandoned.aborted && !budget.isCommitted)) return leave();
      budget?.signal.addEventListener('abort', leave, { once: true });
      budget?.abandoned.addEventListener('abort', leave, { once: true });
      this.waiting.push(place);
      this.startNext();
    });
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
