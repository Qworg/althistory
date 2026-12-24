/**
 * Settle the import jobs a stopped server left unfinished. Run at startup,
 * before the copy sweep (which removes hidden graphs nobody fills), before
 * live stores are repaired and before `JobService` fails every job no process
 * owns.
 *
 * An import writes nothing that counts until its last step, and records what
 * that step is before taking it (`PlannedImportEnd`): the version a merge or a
 * replace is about to record, or a new graph about to be made usable. So a
 * start can tell the two cases apart: the step was taken, and the job is
 * recorded as completed, as it was; or it was not, and the job is failed, the
 * graph it would have changed is as it was, and the hidden graph it was
 * filling is removed.
 */

import type { Container } from '../container';
import type { AsyncJob } from '../models/AsyncJob';
import { discardCopy } from './graphCopyJobs';
import { importJobMetadata, type ImportJobMetadata } from './ImportService';

type RecoveryContainer = Pick<Container, 'jobRepository' | 'removeLiveStore' | 'graphRepository' | 'graphService'>;

export const INTERRUPTED_IMPORT =
  'The server stopped during the import, so nothing was imported. Import the file again.';

export interface RecoveredImports {
  /** Jobs failed, with nothing of theirs kept. */
  failed: number;
  /** Existing graphs whose import had landed: their live store may not have been rebuilt from it yet. */
  landedIn: string[];
}

export async function recoverInterruptedImports(container: RecoveryContainer): Promise<RecoveredImports> {
  const jobs = await container.jobRepository.findAll({ type: 'import', status: ['pending', 'processing'] });
  const recovered: RecoveredImports = { failed: 0, landedIn: [] };
  for (const job of jobs) {
    const metadata = importJobMetadata(job);
    const planned = metadata.planned;
    job.completedAt = new Date().toISOString();
    if (planned && (await hasLanded(container, metadata))) {
      job.status = 'completed';
      job.progress = 100;
      job.progressMessage = 'Import completed';
      job.result = planned.result as unknown as AsyncJob['result'];
      if (planned.version !== undefined) recovered.landedIn.push(planned.graphId);
      console.warn(`Recorded import ${job.id} as completed: it finished, but its end was not recorded`);
    } else {
      if (metadata.newGraphId && (await isUnfinished(container, metadata.newGraphId))) {
        await discardCopy(container, metadata.newGraphId);
      }
      job.fail(INTERRUPTED_IMPORT);
      job.progressMessage = 'Import failed';
      recovered.failed++;
      console.warn(`Failed import ${job.id}, left unfinished by a previous process; nothing of it was kept`);
    }
    delete metadata.planned;
    await container.jobRepository.update(job);
  }
  return recovered;
}

/** Whether the step the job had recorded was taken. */
async function hasLanded(container: RecoveryContainer, { planned }: Partial<ImportJobMetadata>): Promise<boolean> {
  if (!planned) return false;
  if (planned.version === undefined) {
    const graph = await container.graphRepository.findById(planned.graphId).catch(() => null);
    return graph !== null && graph.status !== 'copying';
  }
  const version = await container.graphRepository.getVersion(planned.graphId, planned.version).catch(() => null);
  return version !== null && version.operation === 'import' && version.treeHash === planned.treeHash;
}

/** Whether a graph is still hidden: only such a graph is removed, never one that can be opened. */
async function isUnfinished(container: RecoveryContainer, graphId: string): Promise<boolean> {
  return (await container.graphRepository.findById(graphId).catch(() => null))?.status === 'copying';
}
