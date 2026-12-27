/**
 * A graph copy, run as a job (#47).
 *
 * `POST /graphs/copy` used to copy the whole graph inside the request. A large
 * graph took minutes: the app's client gave up first ("Network error") while
 * the copy carried on, the reply could arrive after a proxy's timeout, and a
 * restart mid-copy left a target graph with only part of its data. The route
 * now checks the request, makes the target graph, records a `copy` job and
 * answers 202; the copy runs here, detached from the request's time budget.
 *
 * A copy that fails is removed, as before: nothing of it is kept. A copy that
 * a stopped server left running is removed on the next start, before the
 * generic sweep that fails jobs no process owns
 * (`recoverInterruptedCopies`, called from `Container.initialize`).
 *
 * The copy's id, to the API and the app, stays the target graph's id: the app
 * switches to a copy by it. The job is found from it (`findCopyJob`).
 *
 * The target graph is made with the status `copying`: it is not listed, and
 * nothing can open, read or write it, until the copy completes and makes it
 * `active` (`GraphService.finishCopy`). A running copy can be cancelled
 * (`requestCopyCancel`): it stops at its next batch (in local mode, its next
 * entity), its graph is removed and its job ends `cancelled`.
 */

import type { Container } from '../container';
import type { IGraph } from '../models/Graph';
import type { AsyncJob, CopyJobParams } from '../models/AsyncJob';
import { CalendarChangedError, DataCorruptionError } from '../utils/errors';
import { calendarMark, calendarsAreChanging } from '../utils/graphWriteLock';
import { beginGraphRead } from '../utils/graphReaders';
import { detachedFromRequest } from '../utils/requestBudget';
import { deferLiveStoreSaves } from '../utils/LocalGraphStore';
import { versionCopyFromHead } from './CopyVersioning';
import type { CopyPlan, CopyProgress, CopyResult, EntityFilter } from './GraphCopyService';

type CopyContainer = Pick<
  Container,
  | 'jobRepository'
  | 'graphCopyService'
  | 'graphRepository'
  | 'graphScopedRepositories'
  | 'graphWriteVersioningService'
  | 'liveStoreSyncService'
  | 'removeLiveStore'
  | 'graphService'
  | 'suggestionFeedbackRepository'
>;

/** What `POST /graphs/copy` has checked and made before the copy runs. */
export interface CopyRequestPlan {
  sourceGraphId: string;
  sourceName: string;
  target: IGraph;
  /** The source's `calendarMark` from before its calendar, which the copy has, was read. */
  datesReadAt?: number;
  copyType: 'full' | 'time_range' | 'filtered';
  range?: { start: Date; end: Date };
  filter?: EntityFilter;
  requestedBy?: string;
}

/** The copies this process is running, by job id: a startup sweep never touches these. */
const running = new Map<string, Promise<void>>();

/** Where a running copy is: whether a cancel was asked for, and whether it is past the point a cancel can stop it. */
interface CopyRun {
  targetGraphId: string;
  cancelRequested: boolean;
  /** Set once the copy has finished copying and is recording its end: too late to cancel. */
  finishing: boolean;
  /** What of the source cannot be read, or changed meanwhile, when that is why the copy failed. */
  damage?: string;
}

/** Each running copy's state, by job id. */
const runs = new Map<string, CopyRun>();

/** Thrown into a copy whose cancel was asked for, at its next batch. */
class CopyCancelledError extends Error {
  constructor() {
    super('The copy was cancelled');
    this.name = 'CopyCancelledError';
  }
}

/** What became of a request to cancel a copy. */
export type CancelRequest =
  /** The copy will stop at its next batch, and its graph be removed. */
  | 'cancelling'
  /** The copy is not running here: it has ended, or it is recording its end. */
  | 'not-running';

/**
 * Ask a running copy to stop. It stops at its next batch (or before it writes
 * anything, if it has not begun), its graph is removed, and its job ends
 * `cancelled`. A copy that has finished copying is past cancelling: it ends
 * as it would have.
 */
export function requestCopyCancel(jobId: string): CancelRequest {
  const run = runs.get(jobId);
  if (!run || run.finishing) return 'not-running';
  run.cancelRequested = true;
  return 'cancelling';
}

/** Whether a cancel was asked for of the copy that job runs, and it has not ended yet. */
export function isCancelling(jobId: string): boolean {
  return runs.get(jobId)?.cancelRequested === true;
}

/**
 * Set when the server begins to stop: the stores a copy writes to are being
 * closed, so a copy that ends after this records nothing and removes nothing.
 * Its job stays `processing`, and the next start removes what it made.
 */
let stopping = false;

/** The server is stopping: running copies will be removed on the next start (see `stopping`). */
export function stopCopies(): void {
  stopping = true;
}

/** For tests: copies may end normally again. */
export function resumeCopies(): void {
  stopping = false;
}

/** How a failed copy's removal went: `removed: false` sends it back to the startup sweep. */
interface CopyOutcome {
  removed?: boolean;
}

/** How far the progress must move before it is written again, in percent. */
const PROGRESS_STEP = 5;
/** The progress at which a copy's version is recorded, and its live store begins to be written. */
const VERSIONED_AT = 50;

/**
 * Each copy job's writes, one after another. A job file is written in place
 * and serialised when the write starts, so a progress write still in flight
 * could otherwise land after the job's end and put it back to `processing`.
 */
const writes = new Map<string, Promise<void>>();

function write(container: Pick<CopyContainer, 'jobRepository'>, job: AsyncJob): Promise<void> {
  const next = (writes.get(job.id) ?? Promise.resolve())
    .then(() => container.jobRepository.update(job))
    .then(() => undefined);
  const settled = next.catch(() => undefined);
  writes.set(job.id, settled);
  void settled.then(() => {
    if (writes.get(job.id) === settled) writes.delete(job.id);
  });
  return next;
}

/**
 * Record a copy job and start the copy. Resolves once the job is recorded;
 * the copy carries on after the request has been answered. If the job cannot
 * be recorded, the target graph is removed here and the call rejects.
 *
 * The source is counted as being read from here to the end of the copy, so it
 * is not removed for good under it.
 */
export async function startCopyJob(container: CopyContainer, plan: CopyRequestPlan): Promise<AsyncJob> {
  const parameters: CopyJobParams = {
    type: 'copy',
    sourceGraphId: plan.sourceGraphId,
    targetGraphId: plan.target.id,
    targetName: plan.target.name,
    copyType: plan.copyType,
    ...(plan.requestedBy ? { requestedBy: plan.requestedBy } : {}),
    madeCopying: true,
  };
  let job: AsyncJob | undefined;
  let endRead: (() => void) | undefined;
  try {
    endRead = beginGraphRead(plan.sourceGraphId, 'copy');
    job = await container.jobRepository.create({ type: 'copy', parameters });
    job.start();
    job.progressMessage = 'Copying';
    await write(container, job);
  } catch (error) {
    endRead?.();
    // The graph goes; the job, if it was made, says why and whether the
    // removal finished (the next start finishes it), not `processing` for ever.
    const removed = await discardCopy(container, plan.target.id);
    if (job) {
      job.fail('The copy could not be started.');
      job.result = { summary: { removed } satisfies CopyOutcome };
      await write(container, job).catch(() => undefined);
    }
    throw error;
  }

  // Not under the request's budget, which would cancel the copy when the request's time ran out.
  const state: CopyRun = { targetGraphId: plan.target.id, cancelRequested: false, finishing: false };
  runs.set(job.id, state);
  const run = detachedFromRequest(() => runCopy(container, plan, job, state));
  running.set(job.id, run);
  void run.finally(() => {
    endRead();
    running.delete(job.id);
    runs.delete(job.id);
  });
  return job;
}

/** The copies still running in this process (for tests and a graceful stop). */
export function runningCopies(): Promise<void>[] {
  return [...running.values()];
}

async function runCopy(container: CopyContainer, plan: CopyRequestPlan, job: AsyncJob, state: CopyRun): Promise<void> {
  const { sourceGraphId, target } = plan;
  try {
    // The copy writes the target's live store entity by entity; it is saved
    // once at the end, before the job is marked complete (#56).
    const result = await deferLiveStoreSaves(() => copyInto(container, plan, job, state));
    // Checked and marked in one step: a cancel asked for after this is refused, not lost.
    if (state.cancelRequested) {
      await cancelCopy(container, job, target.id);
      return;
    }
    state.finishing = true;
    if (!result.success) {
      // The store's own words stay in the server log; the job says it plainly.
      console.error(`Graph copy ${sourceGraphId} -> ${target.id} failed:`, result.errors);
      await failCopy(container, job, target.id, state.damage);
      return;
    }
    if (stopping) return;
    // Listed and opened from now on; a copy that cannot be made usable is removed.
    if (!(await container.graphService.finishCopy(target.id))) {
      throw new Error('The copy could not be made usable: its graph is gone or no longer a copy in progress');
    }
    await settle(container, job, (j) =>
      j.complete({
        summary: {
          sourceGraphId,
          targetGraphId: target.id,
          copiedNodes: result.copiedNodes,
          copiedRelationships: result.copiedRelationships,
          duration: result.duration,
          ...(result.skipped ? { skipped: result.skipped } : {}),
        },
      })
    );
  } catch (error) {
    if (state.cancelRequested && !state.finishing) {
      await cancelCopy(container, job, target.id);
      return;
    }
    // Failing now: a cancel that comes while the copy is removed is refused, not answered 202.
    state.finishing = true;
    console.error(`Graph copy ${sourceGraphId} -> ${target.id} failed:`, error);
    await failCopy(container, job, target.id, state.damage);
  }
}

/** Remove a cancelled copy and record it cancelled, as `failCopy` records a failure. */
async function cancelCopy(container: CopyContainer, job: AsyncJob, targetGraphId: string): Promise<void> {
  if (stopping) return;
  const removed = await discardCopy(container, targetGraphId);
  if (stopping) return;
  const outcome: CopyOutcome = { removed };
  await settle(container, job, (j) => {
    j.cancel();
    j.progressMessage = 'Cancelled; nothing of the copy was kept';
    j.result = { summary: { ...outcome } };
  });
}

const FAILED = 'The copy failed and was removed; nothing of it was kept.';

/**
 * Remove a failed copy and record it failed. A removal that did not finish
 * (the store it writes to is down) is recorded too, so the next start tries
 * it again rather than leaving the copy's nodes behind with no record.
 */
async function failCopy(
  container: CopyContainer,
  job: AsyncJob,
  targetGraphId: string,
  reason = 'The reason is in the server log.'
): Promise<void> {
  if (stopping) return;
  const removed = await discardCopy(container, targetGraphId);
  if (stopping) return;
  const outcome: CopyOutcome = { removed };
  await settle(container, job, (j) => {
    j.fail(`${FAILED} ${reason}`);
    j.result = { summary: { ...outcome } };
  });
}

/** The copy itself: what the route used to do inside the request. */
async function copyInto(
  container: CopyContainer,
  plan: CopyRequestPlan,
  job: AsyncJob,
  state: CopyRun
): Promise<CopyResult> {
  const { sourceGraphId, sourceName, target, copyType, range, filter } = plan;
  const copyService = container.graphCopyService;
  // A cancel stops the copy where it checks: before it writes anything, and after each batch.
  const checkCancel = (): void => {
    if (state.cancelRequested) throw new CopyCancelledError();
  };

  // The copy's first version is the source's head (what a branch records), made before the live
  // store is written: a copy that cannot be versioned has written nothing.
  let versionedNodes = 0;
  let versioned: CopyPlan['versioned'];
  const beforeCopy = async (selected: ReadonlySet<string> | null): Promise<CopyPlan> => {
    checkCancel();
    const recorded = await versionCopyFromHead(
      container,
      sourceGraphId,
      target.id,
      sourceName,
      selected,
      { onProgress: during(0, VERSIONED_AT) },
      copyType === 'filtered' ? filter?.minConfidence : undefined
    ).catch((error: unknown) => {
      if (error instanceof DataCorruptionError) state.damage = error.message;
      throw error;
    });
    versionedNodes = recorded.versionedNodes ?? 0;
    versioned = recorded.versioned;
    return recorded;
  };

  let written = 0;
  const report = (progress: number): void => {
    const percentage = Math.max(0, Math.min(99, Math.floor(progress)));
    if (percentage < written + PROGRESS_STEP) return;
    written = percentage;
    job.updateProgress(percentage);
    // Best effort: a progress write that fails does not fail the copy.
    void write(container, job).catch(() => undefined);
  };
  /** A step that takes the progress from one share of the copy to another, and stops where it is when asked to. */
  const during =
    (from: number, to: number) =>
    (done: number, total: number): void => {
      checkCancel();
      report(from + ((to - from) * done) / Math.max(1, total));
    };
  const copying = during(VERSIONED_AT, 99);
  const progressCallback = (progress: CopyProgress): void => {
    // In local mode the copy service writes no nodes, and says at once that it
    // is done: the version and the live store built from it are the copy.
    if (progress.totalNodes > 0) copying(progress.percentage, 100);
    else checkCancel();
  };

  let result: CopyResult;
  if (copyType === 'time_range' && range) {
    result = await copyService.copyByTimeRange(sourceGraphId, range, target.id, { beforeCopy, progressCallback });
  } else if (copyType === 'filtered' && filter) {
    result = await copyService.copyByEntityFilter(sourceGraphId, filter, target.id, { beforeCopy, progressCallback });
  } else {
    result = await copyService.copyFullGraph(sourceGraphId, target.id, { beforeCopy, progressCallback });
  }

  // A source whose version holds events or arcs its live store does not (it was never rebuilt, or only
  // in part) cannot be copied node by node into a copy that matches: when the copy wrote fewer events
  // and arcs than its version holds (pressures do not count), its live store is built from the version
  // just recorded, as a branch's is. `materialize` clears the target first, so nothing is written twice.
  // In local mode every copy takes this path: the copy service writes no live nodes there (each graph
  // has its own store), it selects the nodes and the version records them.
  if (result.success && versionedNodes > 0 && !state.cancelRequested) {
    try {
      const { eventRepository, arcRepository } = await container.graphScopedRepositories(target.id);
      const count = (await eventRepository.count()) + (await arcRepository.count());
      if (count < versionedNodes) {
        const built = await container.liveStoreSyncService.materialize(target.id, 'branch', {
          onProgress: during(VERSIONED_AT, 99),
          yieldToOthers: true,
        });
        // A copy that holds less than its version does is never reported done in silence. What the
        // rebuild refused (data the source's history holds but no write accepts, which a branch
        // also leaves out) is named in the copy's summary; anything else missing fails the copy.
        const skipped = built.skipped ?? [];
        const skippedNodes = skipped.filter((entity) => entity.type !== 'relationship').length;
        if (built.events + built.arcs + skippedNodes < versionedNodes) {
          throw new Error(
            `built ${built.events + built.arcs} of the ${versionedNodes} events and arcs versioned` +
              (skippedNodes > 0 ? ` (${skippedNodes} refused)` : '')
          );
        }
        if (skipped.length > 0) {
          console.warn(
            `[GraphCopy] ${target.id} was built without ${skipped.length} entities of its version:`,
            skipped
          );
        }
        result = {
          ...result,
          copiedNodes: built.events + built.arcs,
          copiedRelationships: built.relationships,
          ...(skipped.length > 0 ? { skipped } : {}),
        };
      }
    } catch (error) {
      if (error instanceof CopyCancelledError) throw error;
      result = {
        ...result,
        success: false,
        errors: [...(result.errors ?? []), `Building the copy from its version failed: ${error}`],
      };
    }
  }
  // The copy was made with the calendars the source had when it was asked for.
  const mark = plan.datesReadAt;
  if (mark !== undefined && (calendarsAreChanging(sourceGraphId) || calendarMark(sourceGraphId) !== mark)) {
    state.damage = `The calendar of “${sourceName}” changed while it was copied. Copy it again.`;
    throw new CalendarChangedError(sourceGraphId, state.damage);
  }
  // A last look before the copy is reported complete: its version names as
  // many records as were taken from the source's.
  if (result.success && versioned && !state.cancelRequested) {
    const held = await container.graphRepository.getHeadCounts(target.id);
    const short = (['events', 'arcs', 'relationships'] as const).filter((kind) => held[kind] !== versioned![kind]);
    if (short.length > 0) {
      const said = short.map((kind) => `${held[kind]} of ${versioned![kind]} ${kind}`).join(', ');
      result = { ...result, success: false, errors: [...(result.errors ?? []), `The copy holds ${said}`] };
    }
  }
  // A full copy keeps the events' ids, so the suggestions rejected in the
  // source stay rejected in the copy, as in a branch. A partial copy starts
  // without any: its pairs are a different set. Best effort: the copy's data
  // is written, and losing its feedback does not fail it.
  if (result.success && copyType === 'full' && !state.cancelRequested) {
    try {
      await container.suggestionFeedbackRepository.copyTo(sourceGraphId, target.id);
    } catch (error) {
      console.warn(`[GraphCopy] ${target.id} was copied without the suggestion feedback of ${sourceGraphId}:`, error);
    }
  }
  return result;
}

/**
 * Write a job's end, trying a few times. A copy whose end never reaches the
 * disk reads `in_progress` until the next start, which records a completed
 * one (its graph already made usable by `finishCopy`) as completed and
 * removes any other. Nothing is written once the server is stopping (see
 * `stopping`).
 */
async function settle(container: CopyContainer, job: AsyncJob, end: (job: AsyncJob) => void): Promise<void> {
  if (stopping) return;
  const before = {
    status: job.status,
    progress: job.progress,
    completedAt: job.completedAt,
    result: job.result,
    error: job.error,
  };
  end(job);
  for (let attempt = 1; ; attempt++) {
    try {
      await write(container, job);
      return;
    } catch (error) {
      if (attempt >= 3) {
        // What is reported is what is on the disk: an end that was not written
        // is not reported either. The next start settles it (see above).
        Object.assign(job, before);
        console.error(`Could not record the end of copy job ${job.id}; the next start will settle it:`, error);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
    }
  }
}

/**
 * Remove the graph a copy was made into, and every live node it holds, and
 * tell the graph list it is gone. True when all of it went; what cannot be
 * removed is logged, and the copy's own error is the one the caller sees.
 */
export async function discardCopy(
  container: Pick<CopyContainer, 'removeLiveStore' | 'graphRepository' | 'graphService'>,
  graphId: string
): Promise<boolean> {
  let removed = true;
  try {
    await container.removeLiveStore(graphId);
  } catch (error) {
    removed = false;
    console.error(`Could not remove the live data of the failed copy ${graphId}:`, error);
  }
  try {
    await container.graphService.removeGraph(graphId);
  } catch (error) {
    removed = false;
    console.error(`Could not remove the failed copy ${graphId}:`, error);
  }
  return removed;
}

/** The latest copy job that made `targetGraphId`, or null when there is none (an older copy, or one cleaned up). */
export async function findCopyJob(
  container: Pick<CopyContainer, 'jobRepository'>,
  targetGraphId: string
): Promise<AsyncJob | null> {
  const jobs = await container.jobRepository.findAll({ type: 'copy' });
  const made = jobs.filter((job) => (job.parameters as CopyJobParams).targetGraphId === targetGraphId);
  if (made.length === 0) return null;
  return made.reduce((a, b) => (b.createdAt > a.createdAt ? b : a));
}

/**
 * Remove what copies a stopped server left half made, and fail their jobs;
 * and finish removing failed copies whose removal did not finish. Run at
 * startup, before anything can start a copy and before `JobService` fails
 * every job no process owns (which would leave the partial graph).
 */
export async function recoverInterruptedCopies(
  container: Pick<CopyContainer, 'jobRepository' | 'removeLiveStore' | 'graphRepository' | 'graphService'>
): Promise<number> {
  const jobs = (await container.jobRepository.findAll({ type: 'copy' })).filter((job) => !running.has(job.id));
  const unfinished = jobs.filter((job) => job.status === 'pending' || job.status === 'processing');
  const unremoved = jobs.filter(
    (job) =>
      (job.status === 'failed' || job.status === 'cancelled') &&
      (job.result?.summary as CopyOutcome | undefined)?.removed === false
  );
  // Recorded as completed, or left for the next start: not removed.
  const kept: AsyncJob[] = [];
  for (const job of unfinished) {
    const { targetGraphId, madeCopying, sourceGraphId } = job.parameters as CopyJobParams;
    // Made `active` only once the copy completed: a graph no longer `copying`
    // finished (the user may have archived or deleted it since), and only its
    // end went unrecorded (the disk was full). It is kept, and so said.
    const graph =
      madeCopying && targetGraphId ? await container.graphRepository.findById(targetGraphId).catch(() => null) : null;
    if (
      madeCopying &&
      targetGraphId &&
      !graph &&
      (await container.graphRepository.exists(targetGraphId).catch(() => true))
    ) {
      // Listed, but its record could not be read: whether it finished is not
      // known, so it is neither kept as finished nor removed. The next start looks again.
      kept.push(job);
      console.warn(`Left copy ${targetGraphId} for the next start: its graph record could not be read (job ${job.id})`);
      continue;
    }
    const status = graph?.status;
    if (status !== undefined && status !== 'copying') {
      if (job.status === 'pending') job.start();
      job.complete({ summary: { sourceGraphId, targetGraphId } });
      await container.jobRepository.update(job);
      kept.push(job);
      console.warn(
        `Recorded copy ${targetGraphId} as completed: it finished, but its end was not recorded (job ${job.id})`
      );
    }
  }
  const stranded = unfinished.filter((job) => !kept.includes(job));
  for (const job of [...stranded, ...unremoved]) {
    const { targetGraphId } = job.parameters as CopyJobParams;
    const removed = targetGraphId ? await discardCopy(container, targetGraphId) : true;
    // A cancelled or failed copy keeps its own ending; only `removed` is brought up to date.
    if (job.status !== 'failed' && job.status !== 'cancelled') {
      job.fail('The server stopped during the copy, so its partial graph was removed. Copy the graph again.');
    }
    job.result = { summary: { removed } };
    await container.jobRepository.update(job);
    console.warn(
      `Removed copy ${targetGraphId} left unfinished or half removed (job ${job.id})${removed ? '' : '; some of it could not be removed yet'}`
    );
  }
  // A graph still marked as filling that no copy here is filling (its job was
  // lost, or never recorded): it can never complete, and nothing would list
  // or open it, so it is removed too.
  const filling = new Set([...runs.values()].map((run) => run.targetGraphId));
  const handled = new Set([...stranded, ...unremoved].map((job) => (job.parameters as CopyJobParams).targetGraphId));
  const { graphs } = await container.graphRepository.findAll({ status: 'copying', limit: Number.MAX_SAFE_INTEGER });
  let orphans = 0;
  for (const graph of graphs) {
    if (filling.has(graph.id) || handled.has(graph.id)) continue;
    await discardCopy(container, graph.id);
    orphans++;
    console.warn(`Removed graph ${graph.id}, left marked as a copy in progress with no copy running`);
  }
  // Copies removed, not those found finished and kept.
  return stranded.length + unremoved.length + orphans;
}
