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
 */

import type { Container } from '../container';
import type { IGraph } from '../models/Graph';
import type { AsyncJob, CopyJobParams } from '../models/AsyncJob';
import { detachedFromRequest } from '../utils/requestBudget';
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
  | 'clearLiveStore'
>;

/** What `POST /graphs/copy` has checked and made before the copy runs. */
export interface CopyRequestPlan {
  sourceGraphId: string;
  sourceName: string;
  target: IGraph;
  copyType: 'full' | 'time_range' | 'filtered';
  range?: { start: Date; end: Date };
  filter?: EntityFilter;
  requestedBy?: string;
}

/** The copies this process is running, by job id: a startup sweep never touches these. */
const running = new Map<string, Promise<void>>();

/** How far the progress must move before it is written again, in percent. */
const PROGRESS_STEP = 5;

/**
 * Each copy job's writes, one after another. A job file is written in place
 * and serialised when the write starts, so a progress write still in flight
 * could otherwise land after the job's end and put it back to `processing`.
 */
const writes = new Map<string, Promise<void>>();

function write(container: Pick<CopyContainer, 'jobRepository'>, job: AsyncJob): Promise<void> {
  const next = (writes.get(job.id) ?? Promise.resolve()).then(() => container.jobRepository.update(job)).then(() => undefined);
  const settled = next.catch(() => undefined);
  writes.set(job.id, settled);
  void settled.then(() => {
    if (writes.get(job.id) === settled) writes.delete(job.id);
  });
  return next;
}

/**
 * Record a copy job and start the copy. Resolves once the job is recorded;
 * the copy carries on after the request has been answered.
 */
export async function startCopyJob(container: CopyContainer, plan: CopyRequestPlan): Promise<AsyncJob> {
  const parameters: CopyJobParams = {
    type: 'copy',
    sourceGraphId: plan.sourceGraphId,
    targetGraphId: plan.target.id,
    copyType: plan.copyType,
    ...(plan.requestedBy ? { requestedBy: plan.requestedBy } : {}),
  };
  const job = await container.jobRepository.create({ type: 'copy', parameters });
  job.start();
  job.progressMessage = 'Copying';
  await write(container, job);

  // Not the request's: its budget would cancel the copy when the request's time ran out.
  const run = detachedFromRequest(() => runCopy(container, plan, job));
  running.set(job.id, run);
  void run.finally(() => running.delete(job.id));
  return job;
}

/** The copies still running in this process (for tests and a graceful stop). */
export function runningCopies(): Promise<void>[] {
  return [...running.values()];
}

async function runCopy(container: CopyContainer, plan: CopyRequestPlan, job: AsyncJob): Promise<void> {
  const { sourceGraphId, target } = plan;
  try {
    const result = await copyInto(container, plan, job);
    if (!result.success) {
      // The store's own words stay in the server log; the job says it plainly.
      console.error(`Graph copy ${sourceGraphId} -> ${target.id} failed and was removed:`, result.errors);
      await discardCopy(container, target.id);
      await settle(container, job, (j) => j.fail('The copy failed and was removed; nothing of it was kept. The reason is in the server log.'));
      return;
    }
    await settle(container, job, (j) =>
      j.complete({
        summary: {
          sourceGraphId,
          targetGraphId: target.id,
          copiedNodes: result.copiedNodes,
          copiedRelationships: result.copiedRelationships,
          duration: result.duration,
        },
      })
    );
  } catch (error) {
    console.error(`Graph copy ${sourceGraphId} -> ${target.id} failed and was removed:`, error);
    await discardCopy(container, target.id);
    await settle(container, job, (j) => j.fail('The copy failed and was removed; nothing of it was kept. The reason is in the server log.'));
  }
}

/** The copy itself: what the route used to do inside the request. */
async function copyInto(container: CopyContainer, plan: CopyRequestPlan, job: AsyncJob): Promise<CopyResult> {
  const { sourceGraphId, sourceName, target, copyType, range, filter } = plan;
  const copyService = container.graphCopyService;

  // The copy's first version is the source's head (what a branch records), made before the live
  // store is written: a copy that cannot be versioned has written nothing.
  let versionedNodes = 0;
  const beforeCopy = async (selected: ReadonlySet<string> | null): Promise<CopyPlan> => {
    const versioned = await versionCopyFromHead(container, sourceGraphId, target.id, sourceName, selected);
    versionedNodes = versioned.versionedNodes ?? 0;
    return versioned;
  };

  let written = 0;
  const progressCallback = (progress: CopyProgress): void => {
    const percentage = Math.max(0, Math.min(99, Math.floor(progress.percentage)));
    if (percentage < written + PROGRESS_STEP) return;
    written = percentage;
    job.updateProgress(percentage);
    // Best effort: a progress write that fails does not fail the copy.
    void write(container, job).catch(() => undefined);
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
  if (result.success && versionedNodes > 0) {
    try {
      const { eventRepository, arcRepository } = await container.graphScopedRepositories(target.id);
      const count = (await eventRepository.count()) + (await arcRepository.count());
      if (count < versionedNodes) {
        const built = await container.liveStoreSyncService.materialize(target.id, 'branch');
        result = { ...result, copiedNodes: built.events + built.arcs, copiedRelationships: built.relationships };
      }
    } catch (error) {
      result = { ...result, success: false, errors: [...(result.errors ?? []), `Building the copy from its version failed: ${error}`] };
    }
  }
  return result;
}

/** Write a job's end. Best effort: a job that cannot be written is logged, and its copy stands or is gone regardless. */
async function settle(container: CopyContainer, job: AsyncJob, end: (job: AsyncJob) => void): Promise<void> {
  try {
    end(job);
    await write(container, job);
  } catch (error) {
    console.error(`Could not record the end of copy job ${job.id}:`, error);
  }
}

/**
 * Remove the graph a copy was made into, and every live node it holds. Best effort: what cannot be
 * removed is logged, and the copy's own error is the one the caller sees.
 */
export async function discardCopy(container: Pick<CopyContainer, 'clearLiveStore' | 'graphRepository'>, graphId: string): Promise<void> {
  try {
    await container.clearLiveStore(graphId);
  } catch (error) {
    console.error(`Could not remove the live data of the failed copy ${graphId}:`, error);
  }
  try {
    await container.graphRepository.hardDelete(graphId);
  } catch (error) {
    console.error(`Could not remove the failed copy ${graphId}:`, error);
  }
}

/** The latest copy job that made `targetGraphId`, or null when there is none (an older copy, or one cleaned up). */
export async function findCopyJob(container: Pick<CopyContainer, 'jobRepository'>, targetGraphId: string): Promise<AsyncJob | null> {
  const jobs = await container.jobRepository.findAll({ type: 'copy' });
  const made = jobs.filter((job) => (job.parameters as CopyJobParams).targetGraphId === targetGraphId);
  if (made.length === 0) return null;
  return made.reduce((a, b) => (b.createdAt > a.createdAt ? b : a));
}

/**
 * Remove what copies a stopped server left half made, and fail their jobs.
 * Run at startup, before anything can start a copy and before `JobService`
 * fails every job no process owns (which would leave the partial graph).
 */
export async function recoverInterruptedCopies(container: Pick<CopyContainer, 'jobRepository' | 'clearLiveStore' | 'graphRepository'>): Promise<number> {
  const stranded = (await container.jobRepository.findAll({ type: 'copy', status: ['pending', 'processing'] })).filter(
    (job) => !running.has(job.id)
  );
  for (const job of stranded) {
    const { targetGraphId } = job.parameters as CopyJobParams;
    if (targetGraphId) await discardCopy(container, targetGraphId);
    job.fail('The server stopped during the copy, so its partial graph was removed. Copy the graph again.');
    await container.jobRepository.update(job);
    console.warn(`Removed copy ${targetGraphId} that a stopped server left unfinished (job ${job.id})`);
  }
  return stranded.length;
}
